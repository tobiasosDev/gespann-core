import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "../scripts/check-a11y-allowlist.mjs");

test("PR exemptions can only shrink without an explicit exemption in the diff", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "gespann-a11y-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false",
    ...args,
  ], { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "-qm", "no allowlist", "--allow-empty");
  const empty = git("rev-parse", "HEAD");
  const file = "test/browser/allowlist.tsv";
  const scope = "run\t375\tlight\taxe/color-contrast\t";
  const existing = scope + 'div "PostgreSQL databasenot used" > span "not used"';
  const moved = scope + 'div "MySQL databasenot used" > span "not used"';
  const added = scope + 'span "failed"';
  const wrongRule = moved.replace("color-contrast", "label");
  const marker = "# allow-a11y-exemption: Record existing violations";
  const commit = (rows: string[], message: string) => {
    mkdirSync(join(cwd, "test/browser"), { recursive: true });
    writeFileSync(join(cwd, file), [...rows, ""].join("\n"));
    git("add", file);
    git("commit", "-qm", message, "--allow-empty");
    return git("rev-parse", "HEAD");
  };
  const check = (base: string, head: string) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, base, head], { cwd, encoding: "utf8" });
    return { status, output: stdout + stderr };
  };

  const unmarkedBaseline = commit([existing], "baseline without marker");
  assert.match(check(empty, unmarkedBaseline).output, /New accessibility exemptions/);
  git("checkout", "-q", "--detach", empty);
  const baseline = commit([marker, existing], "baseline with marker");
  const bootstrap = check(empty, baseline);
  assert.equal(bootstrap.status, 0, bootstrap.output);
  assert.match(bootstrap.output, /Record existing violations/);
  const pinnedBase = commit([marker, existing, added], "new commit on the base branch");

  const cases = [
    { name: "unchanged", rows: [marker, existing], allowed: true },
    { name: "deletion", rows: [marker], allowed: true },
    { name: "added row also present on pinned base", rows: [marker, existing, added], allowed: false },
    { name: "different element at the same count", rows: [marker, added], allowed: false },
    { name: "different rule on a moved element", rows: [marker, wrongRule], allowed: false },
    { name: "same badge label under a different card", rows: [marker, moved], allowed: false },
    { name: "two changed paths require an override", rows: [marker, moved, scope + 'footer "Status" > span "in progress"'], allowed: false },
    { name: "new override", rows: ["# allow-a11y-exemption: Reviewed exception", added, existing], allowed: true },
  ];
  for (const { name, rows, allowed } of cases) {
    git("checkout", "-q", "--detach", baseline);
    const result = check(pinnedBase, commit(rows, name));
    assert.equal(result.status, allowed ? 0 : 1, name + "\n" + result.output);
    if (!allowed) assert.match(result.output, /New accessibility exemptions/, name);
  }
});
