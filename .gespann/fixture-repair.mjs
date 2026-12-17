import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { readOptional } from "./restart-state.mjs";

export const mixedRepairSupported = process.env.ACCEPTANCE_REPAIR_RETEST === "1";
export const setupRepairSupported = process.env.ACCEPTANCE_DEFERRED_REPAIR === "1";
export const mixedRepairPr = {
  number: 51,
  title: "Show release details and enable checkout",
  body: "The release overview should show its public heading, checkout should confirm the order, and the release page should show Demo 47 as published and Demo 48 as draft.",
};
export const mixedRepairPages = [
  {
    file: "release-overview.html", expect: "The release overview shows the public release heading.",
    title: "Public release overview", detail: "The release overview shows its public heading.",
    background: "#e2f5e8", color: "#164a2b", expectedTitle: "Public release overview",
  },
  {
    file: "release-checkout.html", expect: "Release checkout confirms that the order was placed.",
    title: "Release checkout rejected the order", detail: "The order was rejected and the cart still contains one item.",
    background: "#fce5df", color: "#5c2016", expectedTitle: "Order placed",
  },
];
export const setupRepairPr = {
  number: 52,
  title: "Show the release summary",
  body: "The release summary should show three shipped changes when the copy loads its release summary.",
};
export const repoRecipeRepairPr = {
  number: 56,
  title: "Show the release summary with a repository recipe",
  body: "The release summary should show three shipped changes when the repository's committed .gespann/verify.yml loads it.",
};
export const startupRepairPr = {
  number: 59,
  title: "Stage the release summary from the merged revision",
  body: "The release summary should show three shipped changes. This recipe mistakenly reads from a missing staging directory.",
};
export const setupReleaseFile = "setup-release.json";
export const setupReleasePath = "/release-summary";
export const setupFix = "Add a recipe step that loads the demo release summary on revisions that include it.";
export const setupStep = "Load the demo release summary when present";
export const releaseSummary = "Three changes shipped";
const brokenStage = `tar -C missing-stage -cf - ${setupReleaseFile}`;
export function startupRecipe(recipe) {
  return recipe.replace("\nsetup:\n", `\nsetup:\n  - name: Stage release files\n    run: 'set -o pipefail; ${brokenStage} | tar -xf - -C "$GESPANN_WORK"'\n`);
}

export function repairStartup(gespann, prompt) {
  const input = JSON.parse(readFileSync(join(gespann, "repair-prompt.input.json"), "utf8"));
  const log = input.startup?.log;
  if (!log?.startsWith(join(gespann, "runs") + "/") || !prompt.includes(log) || !readFileSync(log, "utf8").includes("missing-stage")) {
    throw new Error("Missing the first attempt's startup diagnostics");
  }
  const file = join(gespann, "repo-recipe", "verify.yml");
  const original = readFileSync(file, "utf8");
  if (!original.includes(brokenStage)) throw new Error("Expected the failed release staging step");
  writeFileSync(file, original.replace(brokenStage, `git archive HEAD -- ${setupReleaseFile}`));
}

const setupCommand = 'if [ -f /acceptance/fixture-repair.mjs ]; then node /acceptance/fixture-repair.mjs prepare; fi';
const pendingFile = (gespann) => join(gespann, "fixture-setup-repair");
const stateDir = process.env.ACCEPTANCE_STATE_DIR ?? process.env.DATA_DIR;
export const restoreFailureFile = join(stateDir ?? "/data", "fixture-fail-repair-restore");

export function failRestoreAfterRepair() {
  if (!existsSync(".git") || !existsSync(restoreFailureFile)) return;
  const claimed = restoreFailureFile + ".claimed";
  // Rename on the fixture state mount to claim the switch once.
  try {
    renameSync(restoreFailureFile, claimed);
    writeFileSync(".git/fixture-fail-repair-restore", "1");
    rmSync(claimed, { force: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

const validationPrefix = "fixture-setup-validation-";
const validationFile = (id) => join(stateDir, validationPrefix + id);
const validationWait = 5 * 60_000;

export function repairSetup(gespann, fromRepo = false) {
  const project = join(gespann, fromRepo ? "repo-recipe" : "project");
  const file = join(project, "verify.yml");
  const recipe = readFileSync(file, "utf8");
  if (!recipe.includes("\nsetup:\n") || recipe.includes(setupCommand)) {
    throw new Error("Expected the original demo recipe before the setup repair");
  }
  writeFileSync(file, recipe.replace("\nsetup:\n", `\nsetup:\n  - name: ${setupStep}\n    run: '${setupCommand}'\n`));
  appendFileSync(join(project, "NOTES.md"), "The recipe loads the release summary when the checked-out revision includes setup-release.json.\n");
  if (!fromRepo) writeFileSync(pendingFile(gespann), randomUUID());
}

export function pausedValidations() {
  return readdirSync(stateDir).filter((file) => file.startsWith(validationPrefix))
    .map((file) => file.slice(validationPrefix.length))
    .filter((id) => {
      const file = validationFile(id);
      const stat = statSync(file, { throwIfNoEntry: false });
      return stat && Date.now() - stat.mtimeMs < validationWait && readOptional(file) === "paused";
    });
}

export function decideValidation(id, decision) {
  if (!pausedValidations().includes(id)) return false;
  writeFileSync(validationFile(id), decision);
  return true;
}

async function validateOnBase(pending, id) {
  if (existsSync(setupReleaseFile)) throw new Error("Expected the base checkout for release summary validation");
  const control = validationFile(id);
  writeFileSync(control, "paused");
  try {
    const deadline = Date.now() + validationWait;
    while (Date.now() < deadline) {
      const decision = readOptional(control);
      if (decision === "pass") return;
      if (decision === "fail") throw new Error("Fixture rejected base validation of the release summary recipe");
      await setTimeout(250);
    }
    throw new Error("Fixture timed out waiting for a base validation decision");
  } finally {
    rmSync(control, { force: true });
    rmSync(pending, { force: true });
  }
}

if (process.argv[2] === "prepare") {
  const pending = pendingFile(dirname(resolve(process.env.GESPANN_PROJECT)));
  const id = readOptional(pending);
  if (process.env.GESPANN_PR === "0" && id) await validateOnBase(pending, id);
  if (existsSync(setupReleaseFile)) {
    const record = JSON.parse(readFileSync(setupReleaseFile, "utf8"));
    if (record.summary !== releaseSummary) throw new Error("Invalid demo release summary");
    writeFileSync(join(process.env.GESPANN_WORK, setupReleaseFile), JSON.stringify(record));
  }
}
