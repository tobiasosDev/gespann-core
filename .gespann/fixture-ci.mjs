import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const heading = "Open the demo page and check its heading against the change.";
const flows = [
  { id: "sign-in", name: "Sign-in", check: "Sign in to the demo and see Demo account.", path: "/smoke/sign-in", title: "Demo account", files: ["smoke/server.mjs"] },
  { id: "catalog", name: "Catalog smoke", check: "Open /smoke/catalog and confirm the demo catalog loads.", path: "/smoke/catalog", title: "Demo catalog", files: ["smoke/server.mjs", "smoke/catalog.json"] },
  { id: "export", name: "Export smoke", check: "Open /smoke/export and confirm the demo catalog can be exported.", path: "/smoke/export", title: "Catalog export ready", files: ["smoke/server.mjs", "smoke/catalog.json"] },
  { id: "preferences", name: "Preferences smoke", check: "Open /smoke/preferences and confirm the demo preferences load.", path: "/smoke/preferences", title: "Demo preferences", files: ["smoke/server.mjs", "smoke/preferences.html"] },
];
const spec = (id) => `e2e/${id}.test.mjs`;
export const storedChecks = [heading, ...flows.map(({ check }) => check)].join("\n");

const test = (id, path, title, action = "") => `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { smokePage } from "../smoke/server.mjs";

test("${id} end to end", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/") res.end(readFileSync(new URL("../index.html", import.meta.url)));
    else if (!smokePage(req, res)) res.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const response = await fetch("http://127.0.0.1:" + server.address().port + "${path}"${action});
    assert.equal(response.status, 200);
    assert.match(await response.text(), ${title});
  } finally { server.close(); }
});
`;

const workflow = (name, trigger, ids) => `name: ${name}
on:
${trigger}
jobs:
  smoke:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: node --test ${ids.map(spec).join(" ")}
`;

export function smokeFiles() {
  return {
    "smoke/server.mjs": readFileSync(new URL("./fixture-smoke-site.mjs", import.meta.url), "utf8"),
    "smoke/preferences.html": "<!doctype html><title>Demo preferences</title><h1>Demo preferences</h1>\n",
    [spec("heading")]: test("heading", "/", "/<h1>Demo (main branch|PR #42)<\\/h1>/"),
    ...Object.fromEntries(flows.filter(({ id }) => id !== "preferences").map(({ id, path, title }) => [
      spec(id), test(id, path, `/<h1>${title}<\\/h1>/`, id === "sign-in" ? ', { method: "POST", body: "user=demo&password=fixture-demo-password" }' : ""),
    ])),
    ".github/workflows/pr-smoke.yml": workflow("PR smoke", "  pull_request:", ["heading", "sign-in", "catalog"]),
    ".github/workflows/nightly-smoke.yml": workflow("Nightly smoke", '  schedule:\n    - cron: "0 2 * * *"', ["export"]),
  };
}

function coverage() {
  const files = runGit(["ls-files"]).split("\n");
  if (!files.includes("smoke/catalog.json")) return null;
  const jobs = { everyPR: new Map(), nightly: new Map() };
  for (const file of files.filter((name) => /^\.github\/workflows\/[^/]+\.yml$/.test(name))) {
    // The local workflows use a single unfiltered event and explicit node --test paths.
    const workflow = readFileSync(file, "utf8");
    const tests = workflow.match(/^      - run: node --test (.+)$/m)?.[1].split(/\s+/) ?? [];
    const scope = /^  pull_request:\s*$/m.test(workflow) ? jobs.everyPR : /^  schedule:\s*$/m.test(workflow) ? jobs.nightly : null;
    if (scope) for (const test of tests) if (files.includes(test)) scope.set(test, file);
  }
  return jobs;
}

function runGit(args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

export function projectChecks(prompt) {
  const jobs = coverage();
  if (!jobs) return null;
  const scope = prompt.split("\n").find((line) => line.includes("Leave out sign-in on its own"));
  const skipSignIn = Boolean(scope);
  const skipPerPR = scope?.includes("its CI runs on every PR");
  const checks = [heading, ...flows
    .filter(({ id }) => !(skipSignIn && id === "sign-in") && !(skipPerPR && jobs.everyPR.has(spec(id))))
    .map(({ check }) => check)].join("\n") + "\n";
  const notes = prompt.includes("which user flows the repo's own end-to-end tests cover")
    ? "\nEnd-to-end CI coverage\n\n" + [{ id: "heading", name: "Demo heading" }, ...flows].map(({ id, name }) => {
        const file = spec(id);
        const when = jobs.everyPR.has(file) ? `every PR (${jobs.everyPR.get(file)})`
          : jobs.nightly.has(file) ? `nightly only (${jobs.nightly.get(file)})` : null;
        return when ? `- ${name} — ${file}, ${when}\n` : `- ${name} — no end-to-end test\n`;
      }).join("")
    : "";
  return { checks, notes };
}

export function testerChangedFiles(prompt) {
  const range = prompt.match(/`git diff ([0-9a-f]{40}\.\.\.[0-9a-f]{40})`/)?.[1];
  if (!range) throw new Error("Cannot find the tested commit range in the fixture prompt");
  return runGit(["diff", "--name-only", range]).split("\n");
}

export function testerSmokePlan(prompt) {
  const criteria = prompt.match(/^What the team wants checked on every PR:\n([\s\S]*?)\n\n/m)?.[1].split("\n") ?? [];
  const selected = flows.filter(({ check }) => criteria.includes(check));
  if (!selected.length) return null;
  const jobs = coverage();
  if (!jobs) return null;
  const lines = prompt.split("\n");
  const intro = lines.find((line) => line.startsWith("The repo's CI has run its own tests"));
  const signIn = lines.find((line) => line.startsWith("- Signing in is how you reach the checks"));
  const smoke = lines.find((line) => line.startsWith("- A line above that runs a main flow"));
  const filtersCoverage = smoke?.includes("and no end-to-end test") || smoke?.includes("end-to-end tests do not already cover it");
  const summary = lines.find((line) => line.startsWith("- End the summary with the lines above you left out"));
  const changed = testerChangedFiles(prompt);
  const planned = [];
  const omitted = [];
  for (const flow of selected) {
    const { id, name, files } = flow;
    const relevant = files.some((file) => changed.includes(file));
    const reason = id === "sign-in"
      ? signIn && !relevant ? "routine sign-in only" : null
      : smoke?.includes("only when the diff reaches that flow") && !relevant
        ? "outside the PR diff"
        : filtersCoverage && jobs.everyPR.has(spec(id))
          ? `covered on every PR by ${spec(id)}`
          : filtersCoverage && !smoke.includes("A test that runs only nightly or on main does not count") && jobs.nightly.has(spec(id))
            ? `covered nightly by ${spec(id)}`
            : null;
    if (reason) omitted.push(`${name} (${reason})`);
    else planned.push(flow);
  }
  return {
    rules: [intro, signIn, smoke, summary].filter(Boolean),
    planned,
    omitted,
    summary: summary && omitted.length ? ` Omitted ${omitted.join(", ")}.` : "",
  };
}

export async function visitSmoke(flow, url) {
  const target = new URL(flow.path, url);
  const response = await fetch(target, flow.id === "sign-in"
    ? { method: "POST", body: "user=demo&password=fixture-demo-password" }
    : undefined);
  const page = await response.text();
  const ok = response.ok && page.includes(`<h1>${flow.title}</h1>`) &&
    (flow.id !== "export" || (page.includes("PR #42 edition") && page.includes('download="catalog.json"')));
  return { target, ok };
}
