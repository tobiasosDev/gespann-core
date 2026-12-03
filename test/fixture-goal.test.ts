import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { testerPrompt } from "../src/verify/prompt.ts";
import { parseRecipe } from "../src/verify/recipe.ts";
import { judge } from "../src/verify/verdict.ts";

const fixture = fileURLToPath(new URL("../.gespann/fixture-codex.mjs", import.meta.url));
const recipeFile = new URL("../src/verify/recipe.ts", import.meta.url).href;

// The fixture runs outside its usual container for this test. Resolve its built recipe import
// to source so this test can run before npm run build.
const resolveFixtureImport = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from "node:module";
  registerHooks({
    resolve(specifier, context, next) {
      return next(specifier === "/app/dist/verify/recipe.js" ? ${JSON.stringify(recipeFile)} : specifier, context);
    },
  });
`)}`;

test("the scripted tester only passes behavior it exercised", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-fixture-goal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, "work");
  const out = join(dir, "out");
  const last = join(work, "last.txt");
  const verdictFile = join(out, "verdict.json");
  mkdirSync(work);
  mkdirSync(out);

  // Double for screenshot capture. The assertions target coverage and verdicts, and use a
  // real local HTTP response and Git diff.
  writeFileSync(join(dir, "chromium"), `#!/bin/sh
for arg do
  case "$arg" in
    --screenshot=*) touch "\${arg#--screenshot=}"; exit ;;
  esac
done
exit 1
`, { mode: 0o755 });

  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args,
  ], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(dir, "index.html"), "<h1>Demo main branch</h1>");
  git("add", "index.html");
  git("commit", "-qm", "Base");
  const base = git("rev-parse", "HEAD");
  const heading = "<h1>Demo PR #42</h1>";
  const completed = "<h1>Run details</h1><p>Status: Completed</p>";
  writeFileSync(join(dir, "index.html"), heading);
  writeFileSync(join(dir, "run-details.html"), completed);
  git("add", "index.html", "run-details.html");
  git("commit", "-qm", "Demo changes");
  const head = git("rev-parse", "HEAD");

  const requests: string[] = [];
  let details = completed;
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    response.end(request.url === "/run-details" ? details : heading);
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  writeFileSync(join(work, "prepared.json"), JSON.stringify({ url }));
  writeFileSync(join(dir, "fixture-job-release"), "test");
  const recipe = parseRecipe(`version: 1
trigger: { paths: ["**"] }
env:
  up: "true"
  down: "true"
  url: ${url}
`);
  const prompt = (pr: number) => testerPrompt({
    repo: "acceptance-fixture/gespann-demo", pr, head, base, url, work, out, criteria: "", recipe,
  });

  async function run(input: string) {
    rmSync(verdictFile, { force: true });
    requests.length = 0;
    await new Promise<void>((resolve, reject) => {
      const child = execFile(process.execPath, ["--import", resolveFixtureImport, fixture, "exec", "-o", last], {
        cwd: dir,
        env: {
          PATH: dir + delimiter + process.env.PATH,
          ACCEPTANCE_STATE_DIR: dir,
          ACCEPTANCE_APP_GENERATION: "test",
        },
        timeout: 5000,
      }, (error, _stdout, stderr) => {
        if (error) reject(new Error(stderr || error.message));
        else resolve();
      });
      child.stdin?.end(input);
    });
    const verdict = judge(readFileSync(verdictFile, "utf8"), (file) => existsSync(join(out, file)));
    assert.deepEqual(verdict.problems, []);
    return verdict;
  }

  writeFileSync(join(work, "pr.md"), "The goal is to shorten production runs by reusing the rendered run-details page. Open `/run-details` and verify the heading is `Run details` and the page shows `Status: Completed`.");
  const performance = await run(prompt(53));
  assert.equal(performance.outcome, "PASS");
  assert.match(performance.verdict?.summary ?? "", /was not tested because this copy has no production workload/);
  assert.deepEqual(requests, ["/run-details"]);

  const missingInstructions = await run(prompt(53).replace("When the copy cannot show the goal, say so plainly", "Describe the checked page"));
  assert.equal(missingInstructions.outcome, "BLOCKED", "A working fallback page cannot stand in for the missing goal instructions");
  assert.match(missingInstructions.verdict?.summary ?? "", /goal the copy cannot show/);
  assert.deepEqual(requests, []);

  details = "<h1>Run details</h1><p>Status: Running</p>";
  assert.equal((await run(prompt(53))).outcome, "FAIL");
  assert.deepEqual(requests, ["/run-details"]);

  writeFileSync(join(work, "pr.md"), "Change the heading on the fixture site to Demo PR #42.");
  assert.equal((await run(prompt(42))).outcome, "PASS");
  assert.deepEqual(requests, ["/"]);
  assert.equal((await run(prompt(42).replace("Start with the PR's goal", "Start with the checks"))).outcome, "BLOCKED");
  assert.deepEqual(requests, []);

  writeFileSync(join(work, "pr.md"), "Test a refresh failure after the credential expires.");
  assert.equal((await run(prompt(42))).outcome, "BLOCKED", "An unsupported goal must not fall back to the heading");
  assert.deepEqual(requests, []);

  assert.equal((await run(prompt(99))).outcome, "BLOCKED", "A passing demo heading cannot cover an unknown PR");
  assert.deepEqual(requests, []);
});
