//! Shared by the unit tests (src/lib.rs) and the test binaries that start a stand-in program.
use std::{io::Write, path::Path, process::{Command, Stdio}};

/// Writes an executable script through a child process. A process another test thread starts meanwhile
/// inherits every file this process has open for writing until it execs, and Linux refuses to run a file
/// that is open for writing ("Text file busy", ETXTBSY). So this process never opens the script itself.
pub fn write_executable(path: &Path, script: &str) {
    let mut child = Command::new("sh")
        .args(["-c", "cat > \"$0\" && chmod 700 \"$0\""])
        .arg(path)
        .stdin(Stdio::piped())
        .spawn()
        .expect("start sh");
    child.stdin.take().expect("piped stdin").write_all(script.as_bytes()).expect("send the script");
    let status = child.wait().expect("wait for sh");
    assert!(status.success(), "could not write {}: {status}", path.display());
}
