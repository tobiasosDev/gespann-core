import { readFileSync } from "node:fs";
import { join } from "node:path";
import { testerChangedFiles } from "./fixture-ci.mjs";

export const runDetailsPath = "/run-details";
export const runDetailsFile = "run-details.html";
export const performancePr = {
  number: 53,
  title: "Shorten production runs",
  body: "The goal is to shorten production runs by reusing the rendered run-details page. Open `/run-details` and verify the heading is `Run details` and the page shows `Status: Completed`.",
  files: {
    [runDetailsFile]: `<!doctype html><html lang="en"><meta charset="utf-8"><title>Run details</title>
<main><h1>Run details</h1><p>Status: Completed</p></main></html>
`,
  },
};

// This local tester implements the summary instructions for the seeded demo scenarios.
export function readsPrGoal(prompt) {
  return /^1\..*what the PR sets out to achieve.*whether the copy can show it/m.test(prompt) &&
    /^ +"summary" .*Start with the PR's goal/m.test(prompt);
}

export function testsDemoPr(prompt, number) {
  return prompt.startsWith(`You are the independent tester for pull request #${number} of acceptance-fixture/gespann-demo,`);
}

export function readHeadingGoal(prompt, work) {
  const pr = readFileSync(join(work, "pr.md"), "utf8");
  const heading = pr.match(/^Change the heading on the fixture site to ([^.\n]+)\./m)?.[1];
  if (!heading || !testerChangedFiles(prompt).includes("index.html")) {
    throw new Error("The demo PR text and diff must describe a heading change");
  }
  return heading;
}

export function readPerformanceGoal(prompt, work) {
  const pr = readFileSync(join(work, "pr.md"), "utf8");
  const goal = pr.match(/^The goal is to ([^.\n]+)\./m)?.[1];
  const check = pr.match(/Open `(\/[\w-]+)` and verify the heading is `([^`]+)` and the page shows `([^`]+)`\./);
  if (!goal || !check || !testerChangedFiles(prompt).includes(runDetailsFile)) {
    throw new Error("The performance PR text and diff must describe the run-details change");
  }
  const [, path, heading, detail] = check;
  const reportUnmeasurable = readsPrGoal(prompt) && /cannot be judged on a copy that runs on fakes/.test(prompt) &&
    /cannot show the goal, say so plainly/.test(prompt) && /no blocked check/.test(prompt);
  return { goal, path, heading, detail, reportUnmeasurable };
}
