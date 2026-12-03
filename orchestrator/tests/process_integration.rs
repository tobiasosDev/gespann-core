//! Run Node's process-level fixtures against the exact binary compiled by Cargo.
use std::process::Command;

#[test]
fn webhook_to_github() {
    let status = Command::new("node")
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/.."))
        .args(["--test", "test/process/run.mjs"])
        .env("TEST_ORCHESTRATOR", env!("CARGO_BIN_EXE_gespann-orchestrator"))
        .status()
        .expect("start the Node process integration suite");
    assert!(status.success(), "Node process integration suite: {status}");
}
