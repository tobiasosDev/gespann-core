import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const workflow = parse(readFileSync(new URL("../.github/workflows/cla.yml", import.meta.url), "utf8"));
const reminder = workflow.jobs.remind.steps[0].run as string;
const signingSteps = workflow.jobs.cla.steps as { name: string; run?: string; uses?: string }[];
const signer = signingSteps.findIndex(step => step.uses?.startsWith("contributor-assistant/github-action@"));

test("the CLA reminder has the marker the pinned signer recognizes", () => {
  assert.match(reminder, /CLA Assistant Lite bot/);
});

test("signing before the reminder ensures the bot comment exists before invoking the action", () => {
  assert.ok(signer > 0);
  assert.match(signingSteps.slice(0, signer).map(step => step.run).join("\n"), /CLA Assistant Lite bot/);
});

test("successful signing publishes a status on the PR head", () => {
  assert.equal(workflow.jobs.cla.permissions.statuses, "write");
  const status = signingSteps.slice(signer + 1).find(step => step.run?.includes("/statuses/"));
  assert.match(status?.run ?? "", /-f state=success/);
});
