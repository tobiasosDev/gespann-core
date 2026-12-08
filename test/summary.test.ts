import assert from "node:assert/strict";
import { test } from "node:test";
import { testerPrompt } from "../src/verify/prompt.ts";
import { parseRecipe } from "../src/verify/recipe.ts";

test("the tester's summary leads with the PR's goal and says plainly when the copy cannot show it", () => {
  const recipe = parseRecipe('version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://localhost:1\n');
  const prompt = testerPrompt({ repo: "acme/shop", pr: 4, head: "h", base: "b", url: "http://localhost:1", out: "/o", work: "/w", criteria: "", recipe });
  assert.match(prompt, /what the PR sets out to achieve \(its goal\), and whether the copy can show it/);
  assert.match(prompt, /"summary" is for a reviewer who has not read the diff/);
  assert.match(prompt, /Not tested: whether the monthly bill falls/);
  assert.match(prompt, /a goal the copy cannot show is no blocked check/);
});
