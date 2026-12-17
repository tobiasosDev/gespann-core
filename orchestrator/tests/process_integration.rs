//! Run Node's process-level fixtures against the exact binary compiled by Cargo.
use std::process::Command;

fn run_node_suite(file: &str) {
    run_node_suite_with(file, &[]);
}

fn run_node_suite_with(file: &str, env: &[(&str, &str)]) {
    let status = Command::new("node")
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/.."))
        .args(["--test", "--test-concurrency=4", file])
        .env("TEST_ORCHESTRATOR", env!("CARGO_BIN_EXE_gespann-orchestrator"))
        .envs(env.iter().copied())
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

#[test]
fn mixed_versions() {
    // The version matrix needs the previous release's server and worker (scripts/version-matrix.sh); without
    // them it skips, and the setup check still runs.
    run_node_suite("test/process/versions.mjs");
}

// decision.mjs in two halves, so the slower one runs beside the other suites instead of after them.
#[test]
fn verdict_versions() {
    run_node_suite_with("test/process/decision.mjs", &[("GESPANN_DECISION_PART", "matrix")]);
}

#[test]
fn verdict_decisions() {
    run_node_suite_with("test/process/decision.mjs", &[("GESPANN_DECISION_PART", "rest")]);
}
