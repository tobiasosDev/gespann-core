import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const readRelease = (line: string) =>
  spawnSync(process.execPath, ["scripts/read-cli-release.mjs"], {
    input: "# Gespann\n\n## CLI\n\nInstall the CLI.\n\n```bash\n" + line + "\ngespann --help\n```\n",
    encoding: "utf8",
  });

test("the published CLI check uses the README version, independently of the source version", () => {
  for (const flag of ["", " --allow-git=root"]) {
    const line = "npm i -g github:tobiasosDev/gespann-core#cli-v0.1.23" + flag;
    const result = readRelease(line);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), line);
  }
});

test("the documented source install can ship before the first prebuilt release", () => {
  const line = 'git clone https://github.com/tobiasosDev/gespann-core.git && (cd gespann-core && npm ci && npm run build && archive=$(npm pack --ignore-scripts --silent) && npm install -g "./$archive")';
  const result = readRelease(line);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), line);
});

test("a broken source install fails instead of skipping the README smoke test", () => {
  const result = readRelease("git clone https://github.com/tobiasosDev/gespann-core.git && false");
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /README\.md/);
});

test("a malformed install pin fails instead of skipping the published CLI check", () => {
  const result = readRelease("npm i -g github:tobiasosDev/gespann-core#cli-vnext");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /README\.md/);
});

test("release stops before pushing an ineligible or rejected package", (t) => {
  const root = mkdtempSync(join(tmpdir(), "gespann-release-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const remote = join(root, "origin.git");
  const ref = "refs/heads/cli-v0.3.2";
  mkdirSync(join(source, "scripts"), { recursive: true });
  copyFileSync("scripts/release-cli.sh", join(source, "scripts/release-cli.sh"));
  writeFileSync(join(source, "package.json"), '{"version":"0.3.2"}');
  writeFileSync(join(source, "scripts/package-cli.sh"), `
set -e
git init --quiet --initial-branch=cli-v0.3.2 "$1"
git -C "$1" -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false \\
  commit --quiet --allow-empty -m package
`);
  writeFileSync(join(source, "scripts/verify-cli-release.sh"), 'echo "Package rejected" >&2\nexit 1\n');
  writeFileSync(join(root, "npm"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });

  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
      "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: source, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const refuse = (version: string, message: RegExp) => {
    const result = spawnSync("bash", ["scripts/release-cli.sh", version], {
      cwd: source,
      env: { ...process.env, PATH: root + ":" + process.env.PATH },
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
  };
  git("init", "--bare", remote);
  git("init", "--initial-branch=main");
  git("add", ".");
  git("commit", "-m", "source");
  git("remote", "add", "origin", remote);
  git("push", "origin", "main");

  const untracked = join(source, "untracked");
  writeFileSync(untracked, "");
  refuse("0.3.2", /working tree must be clean/);
  rmSync(untracked);

  git("checkout", "--detach");
  git("commit", "--allow-empty", "-m", "unmerged");
  refuse("0.3.2", /already merged into origin\/main/);
  git("checkout", "main");
  refuse("0.3.3", /does not match package.json/);

  const main = git("rev-parse", "HEAD");
  git("--git-dir", remote, "update-ref", ref, main);
  refuse("0.3.2", /already exists on origin/);
  assert.equal(git("--git-dir", remote, "rev-parse", ref), main);
  git("--git-dir", remote, "update-ref", "-d", ref);

  refuse("0.3.2", /Package rejected/);
  assert.equal(git("--git-dir", remote, "for-each-ref", "--format=%(refname)", ref), "");
});
