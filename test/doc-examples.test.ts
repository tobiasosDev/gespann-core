import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { plan } from "../src/verify/plan.ts";
import { parseRecipe } from "../src/verify/recipe.ts";

// Every recipe in docs/examples must stay valid, so the examples cannot rot as the format changes.
const DIR = join(import.meta.dirname, "..", "docs", "examples");
const recipes = readdirSync(DIR).filter((f) => f.endsWith(".yml"));

test("docs/examples has recipes, each with its own guide", () => {
  assert.ok(recipes.length >= 4, `expected at least 4 example recipes, found ${recipes.length}`);
  const guides = new Set(readdirSync(DIR).filter((f) => f.endsWith(".md")));
  for (const f of recipes) assert.ok(guides.has(f.replace(/\.yml$/, ".md")), `${f} has no guide next to it`);
});

for (const file of recipes) {
  test(`docs/examples/${file} is a valid recipe`, () => {
    const recipe = parseRecipe(readFileSync(join(DIR, file), "utf8"));
    assert.equal(recipe.notes, undefined, "the example should need no adjustment by gespann");
    assert.ok(plan(recipe).some((p) => p.phase === "up"));
  });
}
