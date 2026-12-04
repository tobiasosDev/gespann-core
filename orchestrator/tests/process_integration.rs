//! Run Node's process-level fixtures against the exact binary compiled by Cargo.
use std::process::Command;

fn run_node_suite(file: &str) {
    let status = Command::new("node")
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/.."))
        .args(["--test", "--test-concurrency=4", file])
        .env("TEST_ORCHESTRATOR", env!("CARGO_BIN_EXE_gespann-orchestrator"))
        .status()
        .expect("start the Node process integration suite");
    assert!(status.success(), "Node process integration suite {file}: {status}");
}

#[test]
fn webhook_to_github() {
    run_node_suite("test/process/run.mjs");
}

#[test]
fn github_burst() {
    run_node_suite("test/process/burst.mjs");
}

#[test]
fn cross_process_migrations() {
    run_node_suite("test/process/migration.mjs");
}
