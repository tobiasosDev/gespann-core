//! `from_spec` picks the provider and writes the SSH key and known_hosts.

use std::os::unix::fs::PermissionsExt;

use gespann_orchestrator::config::{Config, MacosConfig, SshConfig};
use gespann_orchestrator::sandbox::{from_spec, Platform};

#[tokio::test]
async fn shared_providers_only_route_the_trusted_owner() {
    use gespann_orchestrator::sandbox::pool::Pool;

    let dir = tempfile::tempdir().unwrap();
    let cfg = Config::from(|key| Some(match key {
        "DATA_DIR" => dir.path().to_str().unwrap(),
        "SANDBOX_TRUSTED_OWNER" => "Alice",
        "SANDBOX_PROVIDER" | "SANDBOX_PROVIDER_MACOS" => "ssh",
        "SSH_HOST" | "MACOS_SSH_HOST" => "ci@example.test",
        "MAX_PARALLEL_JOBS" | "MACOS_MAX_PARALLEL_JOBS" => "3",
        _ => return None,
    }.into())).unwrap();
    let pool = Pool::from_config(&cfg).await.unwrap();
    for platform in [Platform::Linux, Platform::Macos] {
        let provider = pool.for_login(Some("Alice"), platform).unwrap();
        assert!(!provider.default);
        assert!(pool.for_login(Some("bob"), platform).is_none());
        assert!(pool.for_login(None, platform).is_none());
    }
}

#[tokio::test]
async fn providers_from_config() {
    assert!(from_spec(&Config::default(), Platform::Linux, "").await.unwrap().is_none());
    let dir = tempfile::tempdir().unwrap();
    let cfg = Config {
        sandbox_provider: "ssh".into(),
        data_dir: dir.path().to_string_lossy().into_owned(),
        ssh: SshConfig { host: "ci@h".into(), key: "KEY".into(), known_hosts: "h ssh-ed25519 AAAA".into(), root: "~/r".into(), ..Default::default() },
        ..Default::default()
    };
    let sb = from_spec(&cfg, Platform::Linux, "ssh").await.unwrap().expect("ssh provider");
    assert_eq!(sb.kind(), "ssh");
    let ssh = dir.path().join("ssh");
    assert_eq!(std::fs::metadata(&ssh).unwrap().permissions().mode() & 0o777, 0o700);
    assert_eq!(std::fs::read_to_string(ssh.join("id")).unwrap(), "KEY\n");
    assert_eq!(std::fs::metadata(ssh.join("id")).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(std::fs::read_to_string(ssh.join("known_hosts.pinned")).unwrap(), "h ssh-ed25519 AAAA\n");
    let docker = Config { sandbox_provider: "docker".into(), ..Default::default() };
    assert_eq!(from_spec(&docker, Platform::Linux, "docker").await.unwrap().unwrap().kind(), "docker");
    assert!(from_spec(&docker, Platform::Macos, "docker").await.unwrap().is_none(), "no Docker for macOS");
}

#[tokio::test]
async fn a_mac_over_ssh_gets_its_own_key() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = Config {
        data_dir: dir.path().to_string_lossy().into_owned(),
        ssh: SshConfig { host: "ci@linux".into(), key: "LINUX".into(), ..Default::default() },
        macos: MacosConfig { provider: "ssh".into(), ssh: SshConfig { host: "me@mac".into(), key: "MAC".into(), root: "~/r".into(), ..Default::default() }, ..Default::default() },
        ..Default::default()
    };
    let sb = from_spec(&cfg, Platform::Macos, "ssh").await.unwrap().expect("macOS ssh provider");
    assert_eq!(sb.kind(), "ssh");
    assert_eq!(std::fs::read_to_string(dir.path().join("ssh-macos/id")).unwrap(), "MAC\n");
    assert!(!dir.path().join("ssh/id").exists(), "the Linux key is written only for a Linux provider");
}

#[tokio::test]
async fn a_shared_ssh_mac_only_offers_one_job_slot() {
    use gespann_orchestrator::sandbox::pool::Pool;

    let dir = tempfile::tempdir().unwrap();
    let cfg = Config::from(|key| Some(match key {
        "DATA_DIR" => dir.path().to_str().unwrap(),
        "SANDBOX_TRUSTED_OWNER" => "alice",
        "SANDBOX_PROVIDER_MACOS" => "ssh",
        "MACOS_SSH_HOST" => "ci@example.test",
        "MACOS_MAX_PARALLEL_JOBS" => "8",
        _ => return None,
    }.into())).unwrap();
    let pool = Pool::from_config(&cfg).await.unwrap();
    let mac = pool.for_login(Some("alice"), Platform::Macos).unwrap();
    assert_eq!(mac.parallel.jobs, 1);
    assert!(mac.parallel.why.contains("Simulator"));
}
