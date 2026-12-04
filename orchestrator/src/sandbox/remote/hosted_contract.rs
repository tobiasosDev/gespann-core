//! The downstream hosted CI supplies real handlers backed by a fake vendor on loopback.

use std::time::Duration;

use anyhow::{ensure, Context, Result};

use crate::db::Db;
use crate::sandbox::{CreateOpts, Purpose, Sandboxes};
use crate::timing;

use super::Remote;

#[tokio::test]
#[ignore = "requires the downstream hosted contract server"]
async fn hosted_contract() -> Result<()> {
    let url = std::env::var("GESPANN_CONTRACT_SANDBOX")?;
    let token = std::env::var("SANDBOX_REMOTE_TOKEN")?;
    let db = Db::open(&std::env::var("DATABASE_PATH")?)?;
    let run = std::env::var("GESPANN_CONTRACT_RUN")?.parse()?;

    let remote = tokio::time::timeout(Duration::from_secs(5), Remote::connect(&url, &token))
        .await??
        .with_patience(Duration::from_secs(2));
    let id = timing::scope(
        &db,
        Some(run),
        remote.create(CreateOpts {
            name: "fixture".into(),
            purpose: Purpose::Project,
            labels: vec![],
            ttl_seconds: None,
        }),
    )
    .await?;

    let root = format!("{}/out", remote.home(&id));
    let proof = remote.download(&id, &format!("{root}/screen.png")).await?;
    assert_eq!(proof, [255, 0, 42], "legacy absolute proof bytes");

    // This worker uses absolute downloads. Also verify the advertised rooted wire
    // protocol that the hosted adapter offers to clients that support it.
    let client = crate::http().timeout(Duration::from_secs(5)).build()?;
    let info: serde_json::Value = client
        .get(format!("{url}/info"))
        .bearer_auth(&token)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(info["downloads"], serde_json::json!(["rooted"]));
    let proof = client
        .get(format!("{url}/sandboxes/{id}/download"))
        .query(&[("root", root.as_str()), ("relative", "screen.png")])
        .bearer_auth(&token)
        .send()
        .await?
        .error_for_status()
        .context("advertised rooted proof download")?
        .bytes()
        .await?;
    assert_eq!(&proof[..], [255, 0, 42], "rooted proof bytes");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        let persisted = db.with(|conn| {
            conn.query_row(
                "select count(*) from run_spans where run_id = ? and phase = 'Sandbox provision'
                   and outcome = 'ok' and started > 0 and ended >= started",
                [run],
                |row| row.get::<_, i64>(0),
            )
        })?;
        if persisted == 1 {
            return Ok(());
        }
        ensure!(
            tokio::time::Instant::now() < deadline,
            "worker did not persist the hosted Sandbox provision event"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
