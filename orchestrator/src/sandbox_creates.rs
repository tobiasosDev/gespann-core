//! Durable caller keys bridge the gap between allocating a sandbox and receiving its provider ID.

use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use futures::{stream, StreamExt};
use sha2::{Digest, Sha256};

use crate::db::{SandboxCreate, Slot};
use crate::sandbox::{pool::Provider, CreateOpts, Platform, Sandboxes, SharedCleanup};
use crate::Ctx;

impl Ctx {
    /// The backend that owns these IDs. No connection credentials are stored in the database.
    pub(crate) fn sandbox_scope(&self, provider: &Provider) -> String {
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
        let id = crate::timing::measured(1, "Sandbox create", sb.create_as(&create.key, opts)).await.with_context(|| format!("could not confirm sandbox allocation {}", create.key))?;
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
        // Legacy lookup can be slow on an unreachable backend. Keep known-provider cleanup moving.
        tokio::join!(self.sweep_known_providers(), async {
            if let Err(error) = self.retire_legacy_forks().await {
                crate::log("warn", &format!("legacy fork sandbox cleanup: {error:#}"));
            }
        });
    }

    async fn sweep_known_providers(&self) {
        stream::iter(self.pool.providers()).for_each_concurrent(4, |provider| async {
            if let Err(error) = self.sweep_provider_creates(provider).await {
                crate::log("warn", &format!("sandbox allocation cleanup: {error:#}"));
            }
        }).await;
    }

    async fn retire_legacy_forks(&self) -> Result<()> {
        let providers: Vec<_> = self.pool.providers().collect();
        if providers.is_empty() || providers.len() != self.pool.routes().len() {
            return Ok(());
        }
        let slots = self.db.idle_legacy_fork_slots()?;
        for slot in slots {
            // A legacy ID has no saved provider. A failed check is not evidence of absence.
            let checks = providers.iter().map(|provider| async {
                let exists = tokio::time::timeout(Duration::from_secs(30), provider.sb.exists(&slot.sandbox_id)).await
                    .context("existence check timed out")??;
                Ok::<_, anyhow::Error>(exists.then_some(*provider))
            });
            let owners = match futures::future::try_join_all(checks).await {
                Ok(results) => results.into_iter().flatten().collect::<Vec<_>>(),
                Err(error) => {
                    crate::log("warn", &format!("could not confirm provider for legacy fork sandbox slot {}: {error:#}; keeping it for a later sweep", slot.id));
                    continue;
                }
            };
            match owners.as_slice() {
                [provider] => self.retire_idle_slot(&slot, provider, &self.sandbox_scope(provider))?,
                [] => {}
                _ => {
                    let matches = owners.iter().map(|provider| provider.key()).collect::<Vec<_>>().join(", ");
                    crate::log("warn", &format!("legacy fork sandbox slot {} matches multiple providers ({matches}); keeping it", slot.id));
                }
            }
        }
        Ok(())
    }

    fn retire_idle_slot(&self, slot: &Slot, provider: &Provider, scope: &str) -> Result<()> {
        if provider.spec == "ssh" {
            self.db.quarantine_idle_ssh_slot(slot, scope, &provider.cleanup_key())
        } else {
            self.db.retire_slot(slot, scope)
        }
    }

    async fn sweep_provider_creates(&self, provider: &Provider) -> Result<()> {
        let scope = self.sandbox_scope(provider);
        let sb = provider.sb.as_ref();
        let retained_limit = provider.retained_project_slots();
        for slot in self.db.idle_slots_on(&scope)? {
            let routed = if let Some(project) = self.db.project(slot.project_id)? {
                self.provider_for(project.owner_id, Platform::parse(&project.platform))?
            } else {
                None
            };
            let overflow = !slot.fork && {
                let retained = self.db.retained_slot_ids(slot.project_id, &scope, retained_limit)?;
                !retained.is_empty() && !retained.contains(&slot.id)
            };
            if slot.fork || overflow || routed.is_some_and(|p| self.sandbox_scope(p) != scope) {
                self.retire_idle_slot(&slot, provider, &scope)?;
            }
        }
        let recoverable = sb.recoverable_creates();
        let expiry = chrono::Utc::now() - chrono::Duration::hours(1);
        let expired = |c: &SandboxCreate| chrono::DateTime::parse_from_rfc3339(&c.created).is_ok_and(|t| t < expiry);
        let orphans = self.db.orphan_creates(&scope)?;
        stream::iter(orphans.into_iter().filter(|c| c.sandbox_id.is_some() || recoverable || expired(c)).take(16))
            .for_each_concurrent(4, |create| async move {
                let cleanup = async {
                    let id = match create.sandbox_id.as_deref() {
                        Some(id) => Some(id.to_owned()),
                        None if recoverable => sb.find_create(&create.key).await?,
                        None => None,
                    };
                    if let Some(id) = id {
                        if provider.spec == "ssh" {
                            // An older allocation sweep may already have detached a project slot.
                            sb.reconcile_shared_host(&id, None, SharedCleanup::Terminate).await?;
                            sb.reconcile_shared_host(&id, None, SharedCleanup::Verify).await?;
                        }
                        sb.remove(&id).await?;
                        self.db.forget_create(&create.key)?;
                    } else if expired(&create) {
                        // A delayed create can still appear within the first hour.
                        self.db.forget_create(&create.key)?;
                    } else {
                        // Let other allocations through while waiting for a delayed create.
                        self.db.defer_create_cleanup(&create)?;
                    }
                    Ok::<(), anyhow::Error>(())
                };
                let error = match tokio::time::timeout(Duration::from_secs(30), cleanup).await {
                    Ok(Ok(())) => return,
                    Ok(Err(error)) => sb.public(&format!("{error:#}")),
                    Err(_) => "cleanup timed out".to_owned(),
                };
                let allocation = format!("{} on {}", create.key, create.provider);
                match self.db.defer_create_cleanup(&create) {
                    Ok(retry) => crate::log("warn", &format!("could not delete allocation {allocation}: {error}; retrying after {retry}")),
                    Err(db_error) => crate::log("warn", &format!("could not delete allocation {allocation}: {error}; could not save retry time: {db_error:#}")),
                }
            }).await;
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

    async fn cleanup_adapter(handler: impl Fn(&str) -> &'static str + Send + 'static) -> Arc<Remote> {
        cleanup_adapter_with_info(r#"{"kind":"remote","home":"/home/fixture"}"#, handler).await
    }

    async fn cleanup_adapter_with_info(info: &'static str, handler: impl Fn(&str) -> &'static str + Send + 'static) -> Arc<Remote> {
        use tokio::io::AsyncBufReadExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut reader = tokio::io::BufReader::new(&mut socket);
                let mut request = String::new();
                reader.read_line(&mut request).await.unwrap();
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).await.unwrap() == 0 || header == "\r\n" {
                        break;
                    }
                }
                let (status, body) = if request.starts_with("GET /info ") {
                    ("200 OK", info)
                } else {
                    (handler(&request), "{}")
                };
                let response = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });
        Arc::new(Remote::connect(&url, "fixture-token").await.unwrap())
    }

    fn cleanup_ctx(db: Db, pool: Pool) -> Ctx {
        Ctx {
            db,
            pool,
            cfg: Config::default(),
            ui: Ui::new("http://127.0.0.1:1", "fixture-secret"),
            locks: Default::default(),
            refresh_backoff: Default::default(),
        }
    }

    #[tokio::test]
    async fn cleanup_finds_completed_legacy_forks_without_another_project_job() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("orchestrator.sqlite");
        let db = Db::memory().unwrap();
        db.with(|c| {
            c.execute_batch("
                insert into users (id, github_id, login, created) values (1, 1, 'owner', 'now');
                insert into projects (id, owner_id, installation_id, repo, repo_id, default_branch, created)
                    values (1, 1, 1, 'owner/repo', 1, 'main', 'now'), (2, 1, 1, 'owner/other', 2, 'main', 'now');
                insert into jobs (id, project_id, kind, status, created) values
                    (1, 1, 'run', 'done', 'now'), (2, 2, 'run', 'running', 'now');
                insert into slots (id, project_id, sandbox_id, job_id, fork) values
                    (1, 1, 'gespann-fork-unique', 1, 1), (2, 1, 'gespann-fork-ambiguous', 1, 1),
                    (3, 2, 'gespann-fork-active', 2, 1);
                alter table slots drop column provider;
                drop table sandbox_creates;
            ")?;
            c.execute("vacuum into ?", [path.to_str().unwrap()])?;
            Ok(())
        }).unwrap();
        let db = Db::open(path.to_str().unwrap()).unwrap();
        assert!(db.slot(1).unwrap().unwrap().provider.is_none());

        let deleted = Arc::new(std::sync::Mutex::new(Vec::new()));
        let owner = cleanup_adapter({
            let deleted = deleted.clone();
            move |request| {
                if request.starts_with("DELETE ") {
                    deleted.lock().unwrap().push(request.to_string());
                }
                "200 OK"
            }
        }).await;
        let other = cleanup_adapter(|request| {
            if request.starts_with("GET /sandboxes/gespann-fork-ambiguous ") {
                "200 OK"
            } else {
                "404 Not Found"
            }
        }).await;
        let pool = Pool::new(vec![
            Provider { spec: "remote".into(), platform: Platform::Linux, sb: owner, parallel: Parallel { jobs: 1, why: "test".into() }, logins: vec![], default: true },
            Provider { spec: "remote".into(), platform: Platform::Macos, sb: other, parallel: Parallel { jobs: 1, why: "test".into() }, logins: vec![], default: true },
        ]);
        let ctx = cleanup_ctx(db, pool);
        ctx.sweep_sandbox_creates().await;
        ctx.sweep_sandbox_creates().await;

        assert_eq!(*deleted.lock().unwrap(), ["DELETE /sandboxes/gespann-fork-unique HTTP/1.1\r\n"]);
        assert!(ctx.db.slot(1).unwrap().is_none());
        assert!(ctx.db.slot(2).unwrap().unwrap().provider.is_none(), "two matching providers leave the slot intact");
        assert!(ctx.db.slot(3).unwrap().unwrap().provider.is_none(), "an active job keeps its slot");
    }

    #[tokio::test]
    async fn cleanup_retries_failures_later_without_starving_the_next_allocation() {
        let sb = cleanup_adapter(|request| {
            if request.starts_with("DELETE /sandboxes/box-17 ") {
                "200 OK"
            } else {
                "403 Forbidden"
            }
        }).await;
        let db = Db::memory().unwrap();
        let pool = Pool::single(sb.clone(), Parallel { jobs: 1, why: "test".into() });
        let ctx = cleanup_ctx(db, pool);
        let scope = ctx.sandbox_scope_of(sb.as_ref()).unwrap();
        for n in 1..=17 {
            let (create, _) = ctx.db.reserve_create(&scope, None).unwrap();
            ctx.db.record_created(&create.key, &format!("box-{n}")).unwrap();
            ctx.db.retire_create(&create.key).unwrap();
            ctx.db.with(|c| c.execute("update sandbox_creates set created = ? where key = ?", [format!("2000-01-01T00:00:{n:02}.000Z"), create.key])).unwrap();
        }
        ctx.sweep_sandbox_creates().await;
        ctx.sweep_sandbox_creates().await;
        let rows = || ctx.db.with(|c| c.query_row("select count(*) from sandbox_creates", [], |r| r.get::<_, i64>(0))).unwrap();
        assert_eq!(rows(), 16, "the seventeenth allocation can be deleted");

        let attempts = |tries: i64| ctx.db.with(|c| c.query_row(
            "select count(*) from sandbox_creates where cleanup_tries = ? and cleanup_after > ?", rusqlite::params![tries, crate::db::now()], |r| r.get::<_, i64>(0),
        )).unwrap();
        assert_eq!(attempts(1), 16, "all failures are persisted and skipped until due");
        ctx.db.with(|c| c.execute("update sandbox_creates set cleanup_after = '2000-01-01T00:00:00.000Z'", [])).unwrap();
        ctx.sweep_sandbox_creates().await;
        assert_eq!(attempts(2), 16, "the same failures are retried when due");
    }

    #[tokio::test]
    async fn sweep_deletes_existing_idle_extra_slots_and_keeps_the_primary() {
        let deleted = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sb = cleanup_adapter({
            let deleted = deleted.clone();
            move |request| {
                if request.starts_with("DELETE ") {
                    deleted.lock().unwrap().push(request.to_string());
                }
                "200 OK"
            }
        }).await;
        let db = Db::memory().unwrap();
        db.with(|c| c.execute_batch("
            insert into users (id, github_id, login, created) values (1, 1, 'tobi', '2026-01-01');
            insert into projects (id, owner_id, installation_id, repo, repo_id, default_branch, created)
                values (1, 1, 1, 'tobi/app', 1, 'main', '2026-01-01');
        ")).unwrap();
        let pool = Pool::single(sb.clone(), Parallel { jobs: 1, why: "test".into() });
        let ctx = cleanup_ctx(db, pool);
        let scope = ctx.sandbox_scope_of(sb.as_ref()).unwrap();
        let done = ctx.db.enqueue(1, "run", None).unwrap();
        ctx.db.end_job(done, "done", None).unwrap();
        let s1 = ctx.db.add_slot(1, "box-primary", done).unwrap();
        let s2 = ctx.db.add_slot(1, "box-extra-1", done).unwrap();
        let s3 = ctx.db.add_slot(1, "box-extra-2", done).unwrap();
        for s in [&s1, &s2, &s3] {
            ctx.db.bind_legacy_slot(s.id, &scope).unwrap();
        }
        ctx.db.release_slots(done).unwrap();

        ctx.sweep_sandbox_creates().await;

        let mut removed = deleted.lock().unwrap().clone();
        removed.sort();
        assert_eq!(
            removed,
            ["DELETE /sandboxes/box-extra-1 HTTP/1.1\r\n", "DELETE /sandboxes/box-extra-2 HTTP/1.1\r\n"],
            "idle extra slots are deleted"
        );
        let slots = ctx.db.slots(1).unwrap();
        assert_eq!(slots.len(), 1, "only the primary slot stays");
        assert_eq!(slots[0].sandbox_id, "box-primary");
    }

    #[tokio::test]
    async fn sweep_retains_at_most_two_idle_slots_on_hosted_linux_and_keeps_macos_at_one() {
        let linux_deleted = Arc::new(std::sync::Mutex::new(Vec::new()));
        // Advertises 5 to prove the orchestrator clamps to at most 2.
        let linux = cleanup_adapter_with_info(
            r#"{"kind":"cloud","home":"/home/fixture","retainedProjectSlots":5}"#,
            {
                let linux_deleted = linux_deleted.clone();
                move |request| {
                    if request.starts_with("DELETE ") {
                        linux_deleted.lock().unwrap().push(request.to_string());
                    }
                    "200 OK"
                }
            },
        ).await;
        let mac_deleted = Arc::new(std::sync::Mutex::new(Vec::new()));
        // Even if a macOS adapter advertises 2, macOS stays capped at 1.
        let mac = cleanup_adapter_with_info(
            r#"{"kind":"cloud mac","home":"/tmp/gespann","retainedProjectSlots":2}"#,
            {
                let mac_deleted = mac_deleted.clone();
                move |request| {
                    if request.starts_with("DELETE ") {
                        mac_deleted.lock().unwrap().push(request.to_string());
                    }
                    "200 OK"
                }
            },
        ).await;
        let db = Db::memory().unwrap();
        db.with(|c| c.execute_batch("
            insert into users (id, github_id, login, created) values (1, 1, 'tobi', '2026-01-01');
            insert into projects (id, owner_id, installation_id, repo, repo_id, default_branch, platform, created)
                values (1, 1, 1, 'tobi/web', 1, 'main', 'linux', '2026-01-01'),
                       (2, 1, 1, 'tobi/ios', 2, 'main', 'macos', '2026-01-01');
        ")).unwrap();
        let pool = Pool::new(vec![
            Provider { spec: "remote".into(), platform: Platform::Linux, sb: linux.clone(), parallel: Parallel { jobs: 4, why: "test".into() }, logins: vec![], default: true },
            Provider { spec: "remote".into(), platform: Platform::Macos, sb: mac.clone(), parallel: Parallel { jobs: 2, why: "test".into() }, logins: vec![], default: true },
        ]);
        let ctx = cleanup_ctx(db, pool);
        let linux_scope = ctx.sandbox_scope_of(linux.as_ref()).unwrap();
        let mac_scope = ctx.sandbox_scope_of(mac.as_ref()).unwrap();
        let done_linux = ctx.db.enqueue(1, "run", None).unwrap();
        let done_mac = ctx.db.enqueue(2, "run", None).unwrap();
        ctx.db.end_job(done_linux, "done", None).unwrap();
        ctx.db.end_job(done_mac, "done", None).unwrap();

        for (id, fork) in [("box-primary", false), ("box-fork", true), ("box-secondary", false), ("box-overflow-1", false), ("box-overflow-2", false)] {
            let s = ctx.db.add_slot_as(1, id, done_linux, fork).unwrap();
            ctx.db.bind_legacy_slot(s.id, &linux_scope).unwrap();
        }
        for id in ["mac-primary", "mac-extra"] {
            let s = ctx.db.add_slot_as(2, id, done_mac, false).unwrap();
            ctx.db.bind_legacy_slot(s.id, &mac_scope).unwrap();
        }
        ctx.db.release_slots(done_linux).unwrap();
        ctx.db.release_slots(done_mac).unwrap();

        ctx.sweep_sandbox_creates().await;

        let mut removed_linux = linux_deleted.lock().unwrap().clone();
        removed_linux.sort();
        assert_eq!(
            removed_linux,
            [
                "DELETE /sandboxes/box-fork HTTP/1.1\r\n",
                "DELETE /sandboxes/box-overflow-1 HTTP/1.1\r\n",
                "DELETE /sandboxes/box-overflow-2 HTTP/1.1\r\n",
            ],
            "hosted Linux deletes forks and 3rd+ idle slots while keeping primary and secondary"
        );
        let linux_kept: Vec<String> = ctx.db.slots(1).unwrap().into_iter().map(|s| s.sandbox_id).collect();
        assert_eq!(linux_kept, ["box-primary", "box-secondary"]);

        assert_eq!(
            *mac_deleted.lock().unwrap(),
            ["DELETE /sandboxes/mac-extra HTTP/1.1\r\n"],
            "macOS still deletes any extra idle slot"
        );
        let mac_kept: Vec<String> = ctx.db.slots(2).unwrap().into_iter().map(|s| s.sandbox_id).collect();
        assert_eq!(mac_kept, ["mac-primary"]);
    }
}
