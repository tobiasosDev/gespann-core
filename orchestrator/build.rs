use std::{env, path::PathBuf, process::Command};

fn main() {
    let inputs = ["src", "docs", "package.json", "package-lock.json", "LICENSE"];
    for input in inputs { println!("cargo:rerun-if-changed=../{input}"); }
    let archive = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("runner.tar.gz");
    let result = Command::new("tar").env("COPYFILE_DISABLE", "1").current_dir("..")
        .args(["-czf"]).arg(archive).args(inputs).status().expect("archive runner sources");
    assert!(result.success(), "could not bundle the sandbox runner");
}
