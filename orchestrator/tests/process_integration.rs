//! Run Node's process-level fixtures against the exact binary compiled by Cargo.
use std::process::Command;

/// One suite at a time: each case starts a real server and worker, so three suites side by side
/// triple the processes competing for a small CI machine within the suites' fixed waits.
static SUITES: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn run_node_suite(file: &str) {
    let _one = SUITES.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let status = Command::new("node")
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/.."))
        .args(["--test", file])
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
fn cross_process_migrations() {
    run_node_suite("test/process/migration.mjs");
}

/// Old and new worker and server with the new runner. The old binaries come from TEST_OLD_ORCHESTRATOR and
/// TEST_OLD_SERVER (see the file); without them only the current pair runs.
#[test]
fn mixed_versions() {
    run_node_suite("test/process/mixed.mjs");
}
