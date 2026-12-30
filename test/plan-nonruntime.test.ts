import assert from "node:assert/strict";
import { test } from "node:test";
import { isRuntimeFile } from "../src/verify/plan.ts";

test("isRuntimeFile filters benchmarks, evals, golden-runs, snapshots, stories and CI configs without hiding app code or recipes", () => {
  for (const path of [
    "bench/ports.ts",
    "core/benches/pdf_bench.rs",
    "evals/golden/run.ts",
    "golden-run/replay.ts",
    "src/foo.bench.ts",
    "src/Button.stories.tsx",
    "src/button.snap",
    ".circleci/config.yml",
    ".gitlab-ci.yml",
    "renovate.json",
  ]) {
    assert.equal(isRuntimeFile(path), false, `expected non-runtime: ${path}`);
  }
  for (const path of [
    ".gespann/verify.yml",
    "src/server/app.ts",
    "web/src/App.tsx",
    "ops/restart-dev-db.sh",
    "package.json",
  ]) {
    assert.equal(isRuntimeFile(path), true, `expected runtime: ${path}`);
  }
});
