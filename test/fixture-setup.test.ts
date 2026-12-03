import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseRecipe } from "../src/verify/recipe.ts";
// @ts-expect-error The Docker fixture runs as plain JavaScript.
import { setupKitNames, withFixtureKits } from "../.gespann/fixture-setup.mjs";

test("fixture Setup adds requested blocks and drops them when the choice changes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-fixture-setup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const last = join(dir, "setup-last.txt");
  const input = join(dir, "setup-prompt.input.json");
  const recipe = readFileSync(new URL("../.gespann/fixture-recipe.yml", import.meta.url), "utf8");
  const rerun = () => parseRecipe(withFixtureKits(recipe, setupKitNames(last)));

  assert.deepEqual(rerun().uses, [], "legacy Setup has no input file");

  writeFileSync(input, JSON.stringify({ kits: { redis: "use", postgres: "own" } }));
  const selected = rerun();
  assert.deepEqual(selected.uses.map(({ kit, provides }) => [kit, provides]), [["redis", ["REDIS_URL"]]]);
  assert.equal(selected.setup[0]?.name, "Check Redis before starting the demo site");
  assert.equal(selected.cleanup[0]?.name, "Confirm the Redis container was removed");

  writeFileSync(input, JSON.stringify({ kits: { redis: "own", mail: "use" } }));
  const changed = rerun();
  assert.deepEqual(changed.uses.map(({ kit }) => kit), ["mail"]);
  assert.equal(changed.cleanup.length, 0);

  writeFileSync(input, JSON.stringify({}));
  assert.deepEqual(rerun().uses, [], "current Setup can leave choices unset");
});
