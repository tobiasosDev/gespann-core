import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { RunContext } from "../../src/verify/run.ts";

export function runContext(t?: TestContext, prefix = "gespann-run-"): RunContext {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  if (t) t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  writeFileSync(join(root, "verify.yml"), "");
  return { root, recipeFile: join(root, "verify.yml"), pr: "7", head: "a".repeat(40), base: "b".repeat(40), run: "0123456789ab", work: join(root, "work"), out: join(root, "out") };
}
