import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RunContext } from "../../src/verify/run.ts";

export const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5f3d2b50000000049454e44ae426082", "hex");

export function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.test", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.test" },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

export function makeGitRepo(prefix = "gespann-git-repo-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "test@example.test"]);
  return dir;
}

export function commitAll(dir: string, message: string): string {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", message, "--allow-empty"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

/** A repo whose PR commit changes `file`: the run's base and head. */
export function repoChange(file: string, prefix = "gespann-repo-"): RunContext {
  const dir = makeGitRepo(prefix);
  writeFileSync(join(dir, "README.md"), "base\n");
  const base = commitAll(dir, "base");
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), "change\n");
  const head = commitAll(dir, "pr");
  writeFileSync(join(dir, "verify.yml"), "");
  return { root: dir, recipeFile: join(dir, "verify.yml"), pr: "7", head, base, run: "0123456789ab", work: join(dir, "run", "work"), out: join(dir, "run", "out") };
}
