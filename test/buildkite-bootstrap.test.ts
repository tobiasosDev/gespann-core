import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const buildkite = fileURLToPath(new URL("../.buildkite/", import.meta.url));

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "gespann-buildkite-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "CI fixture");
  git("config", "user.email", "ci@invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", "/dev/null");
  git("commit", "-qm", "first", "--allow-empty");
  git("branch", "pr");
  writeFileSync(join(cwd, "file"), "base\n");
  git("add", "file");
  git("commit", "-qm", "base change");
  git("switch", "-q", "pr");
  git("remote", "add", "origin", cwd);
  writeFileSync(join(cwd, "buildkite-agent"), `#!/usr/bin/env bash
case "$*" in
  "meta-data get gespann:base-sha --default ") exit 0 ;;
  "meta-data set gespann:base-sha "*) exit 0 ;;
  "pipeline upload .buildkite/pipeline.yml")
    [[ "$FIXTURE_FAIL_UPLOAD" != 1 ]] || exit 17
    cat "$FIXTURE_BUILDKITE/pipeline.yml" > uploaded.yml ;;
  "pipeline upload --no-interpolation") cat > uploaded.yml ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const run = (base: string, failUpload = false) => spawnSync("bash", ["-c", 'source "$1/hooks/post-checkout" && bash "$1/jobs/upload.sh"', "fixture", buildkite], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${cwd}:${process.env.PATH}`,
      FIXTURE_BUILDKITE: buildkite,
      FIXTURE_FAIL_UPLOAD: failUpload ? "1" : "0",
      BUILDKITE_PULL_REQUEST: "1",
      BUILDKITE_PULL_REQUEST_BASE_BRANCH: base,
      BUILDKITE_COMMIT: git("rev-parse", "HEAD"),
      BUILDKITE_STEP_KEY: "pipeline-upload",
      BUILDKITE_COMMAND: ".buildkite/jobs/upload.sh",
    },
  });
  const upload = () => readFileSync(join(cwd, "uploaded.yml"), "utf8");
  return { cwd, git, run, upload };
}

test("an unavailable PR base fails the configured ci/core bootstrap before upload", (t) => {
  const { run, upload } = fixture(t);
  const result = run("missing");
  assert.equal(result.status, 1, result.stderr);
  assert.throws(upload, { code: "ENOENT" });
  const bootstrap = parse(readFileSync(join(buildkite, "bootstrap.yml"), "utf8"));
  assert.deepEqual(bootstrap.notify, [{
    github_commit_status: { context: "ci/core" },
    if: "build.pull_request.repository.fork != true",
  }]);
  assert.equal(bootstrap.agents.queue, "gespann");
  assert.equal(bootstrap.steps[0].command, ".buildkite/jobs/upload.sh");
  assert.match(result.stderr, /Could not fetch PR base branch missing\./);
});

test("a rejected pipeline upload fails the bootstrap with a useful message", (t) => {
  const { run, upload } = fixture(t);
  const result = run("main", true);
  assert.equal(result.status, 17, result.stderr);
  assert.throws(upload, { code: "ENOENT" });
  assert.match(result.stderr, /Could not upload the Buildkite test pipeline\./);
});

test("the bootstrap sends a merge conflict to a failing job on the normal queue", (t) => {
  const { cwd, git, run, upload } = fixture(t);
  writeFileSync(join(cwd, "file"), "conflicting change\n");
  git("add", "file");
  git("commit", "-qm", "PR change");
  const result = run("main");
  assert.equal(result.status, 0, result.stderr);
  const pipeline = parse(upload());
  assert.equal(pipeline.agents.queue, "gespann");
  assert.equal(pipeline.steps.length, 1);
  assert.equal(pipeline.steps[0].key, "merge-conflict");
  assert.equal(pipeline.steps[0].label, "merge conflict with main: rebase needed");
  assert.equal(pipeline.steps[0].command, ".buildkite/jobs/merge-conflict.sh");
  const job = spawnSync("bash", [join(buildkite, "jobs/merge-conflict.sh")], {
    env: { ...process.env, BUILDKITE_PULL_REQUEST_BASE_BRANCH: "main" },
    encoding: "utf8",
  });
  assert.equal(job.status, 1, job.stderr);
  assert.match(job.stderr, /Merge conflict with main: rebase needed\./);
});

test("a clean merge uploads the normal pipeline unchanged", (t) => {
  const { run, upload } = fixture(t);
  const result = run("main");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(upload(), readFileSync(join(buildkite, "pipeline.yml"), "utf8"));
});
