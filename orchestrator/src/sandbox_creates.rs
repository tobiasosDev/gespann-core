//! Durable caller keys bridge the gap between allocating a sandbox and receiving its provider ID.

use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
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

    async fn allocate(&self, sb: &dyn Sandboxes, create: &SandboxCreate, fresh: bool, mut opts: CreateOpts) -> Result<String> {
        if let Some(id) = &create.sandbox_id {
            return Ok(id.clone());
        }
        if !fresh && !sb.recoverable_creates() {
            bail!("The sandbox service did not confirm a previous allocation. Ask an operator to check allocation {} before starting a new run.", create.key);
        }
        opts.labels.push(("gespann_create".into(), create.key.clone()));
        let id = sb.create_as(&create.key, opts).await.with_context(|| format!("could not confirm sandbox allocation {}", create.key))?;
        self.db.record_created(&create.key, &id)?;
        Ok(id)
    }

    pub(crate) async fn create_project_sandbox(&self, sb: &dyn Sandboxes, project: i64, job: i64, fork: bool, opts: CreateOpts) -> Result<Slot> {
        let provider = self.sandbox_scope_of(sb)?;
        let (create, fresh) = self.db.reserve_create(&provider, Some(job))?;
        self.allocate(sb, &create, fresh, opts).await?;
        self.db.attach_created(&create, project, job, fork)
    }

    pub(crate) async fn create_login_sandbox(&self, sb: &dyn Sandboxes, opts: CreateOpts) -> Result<String> {
        let provider = self.sandbox_scope_of(sb)?;
        let (create, fresh) = self.db.reserve_create(&provider, None)?;
        let result = self.allocate(sb, &create, fresh, opts).await;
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
        for create in self.db.orphan_creates(&scope)?.into_iter().filter(|c| c.sandbox_id.is_some() || sb.recoverable_creates()).take(16) {
            let cleanup = async {
                let id = match create.sandbox_id {
                    Some(id) => Some(id),
                    None => sb.find_create(&create.key).await?,
                };
                if let Some(id) = id {
                    sb.remove(&id).await?;
                    self.db.forget_create(&create.key)?;
                } else if chrono::DateTime::parse_from_rfc3339(&create.created).is_ok_and(|t| t < chrono::Utc::now() - chrono::Duration::hours(1)) {
                    // A delayed create can still appear after an initial negative lookup.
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
