import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("the generated orchestrator Dockerfile shares Cargo sources with the license collector", () => {
  const dockerfile = execFileSync(
    process.execPath,
    [".gespann/cache-build.mjs", "orchestrator/Dockerfile"],
    { cwd: new URL("../", import.meta.url), encoding: "utf8" },
  );
  const steps = dockerfile.split("\n");
  const compile = steps.find((step) => step.includes("touch src/main.rs src/lib.rs && cargo build"));
  const collect = steps.find((step) => step.includes("sh collect-licenses.sh /licenses"));
  assert.ok(compile);
  assert.ok(collect);

  for (const directory of ["registry", "git"]) {
    const mount = compile.split(" ").find((part) => part.endsWith(`target=/usr/local/cargo/${directory}`));
    assert.ok(mount, `compilation is missing its Cargo ${directory} mount`);
    assert.ok(collect.split(" ").includes(mount), `license collection is missing the shared Cargo ${directory} mount`);
  }
});
