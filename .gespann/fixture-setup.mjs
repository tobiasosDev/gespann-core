import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

// The worker saves the input beside the rendered prompt. Legacy workers only wrote the prompt.
export function setupKitNames(last) {
  let input;
  try {
    input = JSON.parse(readFileSync(join(dirname(last), "setup-prompt.input.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return Object.entries(input.kits ?? {})
    .filter(([, choice]) => choice === "use")
    .map(([kit]) => kit);
}

export const redisDemo = {
  id: 2005, full_name: "acceptance-fixture/redis-demo", private: true, default_branch: "main",
};

export function withFixtureKits(recipe, kits) {
  if (!kits.length) return recipe;
  if (kits.includes("redis")) {
    recipe = recipe.replace("setup:\n", `setup:
  - name: Check Redis before starting the demo site
    run: 'node /acceptance/fixture-redis-ping.mjs'
`);
    recipe += `cleanup:
  - name: Confirm the Redis container was removed
    run: |
      ids=$(docker ps -aq --filter "name=^gespann-$GESPANN_RUN-redis$") &&
        test -z "$ids" && printf '%s\\n' "Redis container removed"
`;
  }
  // A covered call passes; an uncovered one, hidden with `|| true` as an app might, has to block the run.
  if (kits.includes("fixture-parcels")) recipe = recipe.replace("setup:\n", `setup:
  - name: Send a parcel through the stand-in
    run: 'curl -fsS -X POST "$PARCELS_URL/parcels"'
`);
  if (kits.includes("fixture-rates")) recipe = recipe.replace("setup:\n", `setup:
  - name: Ask the stand-in for a rate it does not cover and hide the error
    run: 'curl -fsS "$RATES_URL/rates" || true'
`);
  return `uses: ${JSON.stringify(kits)}\n${recipe}`;
}
