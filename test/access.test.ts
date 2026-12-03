import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { accessLines, dataLines, renderComment } from "../src/server/comment.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { open } from "../src/server/openrouter.ts";
import { repairPrompt, setupPrompt, testerPrompt } from "../src/verify/prompt.ts";
import { parseRecipe, RecipeError } from "../src/verify/recipe.ts";
import { accessUses, finish, prepare, switchFlag, takeKeys, type RunContext } from "../src/verify/run.ts";
import { setupCopyHttp } from "./fixtures/copy-http.ts";

setupCopyHttp();

const KEY = "mac-provider-key-0123456789";

const recipe = (access: string) => `
version: 1
trigger: { paths: ["**"] }
setup:
  - { name: sneaky, run: 'echo "MAC_PROVIDER_TOKEN=from-env-file" >> "$GESPANN_ENV"' }
flags: { run: 'echo "flags with $MAC_PROVIDER_TOKEN"', switch: 'echo "switch saw \${MAC_PROVIDER_TOKEN:-nothing}"' }
env:
  up: 'echo "up saw \${MAC_PROVIDER_TOKEN:-nothing}" > "$GESPANN_WORK/seen"; echo "token is $MAC_PROVIDER_TOKEN"'
  down: 'echo "down saw \${MAC_PROVIDER_TOKEN:-nothing}" >> "$GESPANN_WORK/seen"'
  url: $TEST_COPY_URL
${access}`;

const ACCESS = `access:
  - name: MAC_PROVIDER_TOKEN
    about: Mac sandbox provider
    paths: ["orchestrator/src/sandbox/**"]
`;

const git = (dir: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", dir, "-c", "user.email=t@example.test", "-c", "user.name=t", ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

/** A repo whose PR commit changes `file`: the run's base and head. */
function repo(file: string): RunContext {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gespann-access-")));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "base\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD");
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), "change\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "pr");
  const head = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "verify.yml"), "");
  return { root: dir, recipeFile: join(dir, "verify.yml"), pr: "7", head, base, run: "0123456789ab", work: join(dir, "run", "work"), out: join(dir, "run", "out") };
}

function keysFile(c: RunContext): string {
  const f = join(c.root, "keys.json");
  writeFileSync(f, JSON.stringify({ MAC_PROVIDER_TOKEN: KEY, OTHER: "not in the recipe" }));
  return f;
}

test("recipe: access lists each faked service with its variable, its name and the code that talks to it", () => {
  const r = parseRecipe(recipe(ACCESS));
  assert.deepEqual(r.access, [{ name: "MAC_PROVIDER_TOKEN", about: "Mac sandbox provider", paths: ["orchestrator/src/sandbox/**"] }]);
  assert.deepEqual(parseRecipe(recipe("")).access, []);
  const problems = (text: string) => {
    try {
      parseRecipe(recipe(text));
      return [];
    } catch (err) {
      return (err as RecipeError).problems;
    }
  };
  assert.match(problems("access:\n  - { name: mac_token, about: Mac, paths: [a] }\n").join(), /access\[0\]\.name: an environment variable/);
  assert.match(problems("access:\n  - { name: GESPANN_TOKEN, about: Mac, paths: [a] }\n").join(), /not starting with GESPANN_/);
  assert.match(problems("access:\n  - { name: MAC_TOKEN, about: Mac }\n").join(), /access\[0\]\.paths: needs the files/);
  assert.match(problems("access:\n  - { name: MAC_TOKEN, about: Mac, paths: [a] }\n  - { name: MAC_TOKEN, about: Mac 2, paths: [b] }\n").join(), /access "MAC_TOKEN" is listed twice/);
  assert.match(problems("access:\n  - { name: MAC_TOKEN, about: Mac, paths: [a], key: x }\n").join(), /access\[0\]\.key: unknown field/);
});

test("a PR that changes the service's code runs against the real service; the key file is gone and no log shows the key", async () => {
  const c = repo("orchestrator/src/sandbox/macos.rs");
  const r = parseRecipe(recipe(ACCESS));
  const file = keysFile(c);
  const prepared = await prepare(c, r, [], file);
  assert.ok(prepared.ok);
  // A plain key map comes from a worker older than the approved policy: the run says so instead of staying silent.
  assert.match(prepared.accessNotice ?? "", /approved key policy is not in force for this run: an older part of gespann handed the keys out without it/);
  assert.equal(existsSync(file), false, "prepare deletes the keys at once");
  assert.equal(readFileSync(join(c.work, "seen"), "utf8"), `up saw ${KEY}\n`);
  const access = JSON.parse(readFileSync(join(c.work, "access.json"), "utf8"));
  assert.deepEqual(access, [{ name: "MAC_PROVIDER_TOKEN", about: "Mac sandbox provider", real: true, why: "the PR changes orchestrator/src/sandbox/macos.rs" }]);
  const log = readFileSync(join(c.work, "run.log"), "utf8");
  assert.ok(log.includes("token is [key]"), log);
  assert.equal(log.includes(KEY), false, "the key never reaches the run log the tester reads");
  for (const f of ["env", "state.json", "context.json"]) assert.equal(existsSync(join(c.work, f)) && readFileSync(join(c.work, f), "utf8").includes(KEY), false, f);
  assert.equal(readFileSync(join(c.work, "flags.md"), "utf8"), "flags with [key]\n", "the flag sheet the tester reads has no key");
  // A later process (a flag switch, finish) has no key file: there the key is gone, and the result says
  // that checks after the switch may have used the fake.
  assert.match((await switchFlag(c, r, "x", "on")).output, /switch saw nothing/);
  await switchFlag(c, r, "x", "off");
  writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "SKIP", summary: "nothing to test", checks: [], proof: [] }));
  const f = await finish(c, r, 1000);
  assert.deepEqual(f.judged.access, [{ name: "MAC_PROVIDER_TOKEN", about: "Mac sandbox provider", real: true, why: "the PR changes orchestrator/src/sandbox/macos.rs; a feature-flag switch ran without the key, so checks after it may have used the fake" }]);
});

// The note says when a service gespann started exited (while the switch command ran, or after it), never that the
// switch stopped it: gespann sees the exit, not its cause (batch-89 D4). It appears exactly when such an exit was seen.
const MODES = ["leaves the services alone", "restarts a service", "stops a service after it returns", "fails while a service exits", "runs while something else stops a service"] as const;
for (const mode of MODES) test(`a flag switch that ${mode} keeps the result; a note says only when a service exited`, async () => {
  const c = repo("orchestrator/src/sandbox/macos.rs");
  const r = parseRecipe(recipe(ACCESS));
  r.services.push({ name: "cache", run: "echo $$ > cache.pid; exec sleep 60", ready: "test -s cache.pid", readyTimeout: 5 });
  if (mode === "restarts a service") r.flags!.switch = 'kill "$(cat cache.pid)"';
  if (mode === "stops a service after it returns") r.flags!.switch = '(sleep 0.3; kill "$(cat cache.pid)") >/dev/null 2>&1 &';
  if (mode === "fails while a service exits") r.flags!.switch = 'kill "$(cat cache.pid)"; exit 3';
  if (mode === "runs while something else stops a service") r.flags!.switch = "sleep 1";
  assert.ok((await prepare(c, r, [], keysFile(c))).ok);
  // batch-89 D4: the test harness, not the switch, stops the cache while the switch command sleeps.
  const other = mode === "runs while something else stops a service" ? setTimeout(() => process.kill(Number(readFileSync(join(c.root, "cache.pid"), "utf8")), "SIGTERM"), 300) : undefined;
  const switched = await switchFlag(c, r, "new-cart", "on");
  clearTimeout(other);
  assert.equal(switched.ok, mode !== "fails while a service exits");
  const during = {
    "restarts a service": "While the command switching the feature flag new-cart on ran, cache (started by gespann) exited or restarted, so the flag states may not have run against the same services.",
    "runs while something else stops a service": "While the command switching the feature flag new-cart on ran, cache (started by gespann) exited or restarted, so the flag states may not have run against the same services.",
    "fails while a service exits": "While the failed command to switch the feature flag new-cart on ran, cache (started by gespann) exited or restarted, so the flag states may not have run against the same services.",
  }[mode as string];
  if (during) assert.ok(switched.output.includes(`Note: ${during} Say so in your report, naming them.`), switched.output);
  else assert.doesNotMatch(switched.output, /Note:/);
  assert.doesNotMatch(switched.output, /switching new-cart on stopped|stopped or restarted cache/, "never says the switch stopped it");
  if (mode === "stops a service after it returns") await new Promise((done) => setTimeout(done, 800));
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  for (const f of ["off.png", "on.png"]) writeFileSync(join(c.out, f), png);
  const off = { expect: "[new-cart off] the cart looks as on main", observed: "same cart", result: "pass", proof: ["off.png"], flag: "new-cart", state: "off" };
  const on = { expect: "[new-cart on] the new cart opens", observed: "it opens", result: "pass", proof: ["on.png"], flag: "new-cart", state: "on" };
  writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "PASS", summary: "s", checks: [off, on], flags: [{ flag: "new-cart", tested: true, how: "flags.switch" }], proof: ["off.png", "on.png"] }));
  const f = await finish(c, r, 1000);
  assert.deepEqual(f.judged.problems, []);
  assert.equal(f.outcome, "PASS", "a note never changes the outcome");
  assert.deepEqual(f.judged.verdict?.checks.map((x) => x.result), ["pass", "pass"]);
  const later = mode === "stops a service after it returns" ? "After the command switching the feature flag new-cart on returned, cache (started by gespann) exited or restarted before the next switch or the end of the test, so the flag states may not have run against the same services." : undefined;
  const expected = during ? [during] : later ? [later] : undefined;
  assert.deepEqual(f.judged.flagNotes, expected);
  const body = renderComment({ outcome: f.outcome, judged: f.judged, files: ["off.png", "on.png"], fileUrl: (x) => x, runUrl: "u", baseUrl: "https://x", head: "abcdef123", baseRef: "main" });
  assert.equal(body.includes("- Note: "), !!expected);
});

test("a failed flag scan is named in the result", async () => {
  const c = repo("web/src/pages/Run.tsx");
  const r = parseRecipe(recipe(ACCESS));
  assert.ok((await prepare(c, r, [], keysFile(c))).ok);
  writeFileSync(join(c.work, "flag-changes.json"), "null\n");
  writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "SKIP", summary: "nothing to test", checks: [], proof: [] }));
  const f = await finish(c, r, 1000);
  assert.equal(f.outcome, "SKIP");
  assert.match(f.judged.flagNotes?.join(" ") ?? "", /could not scan the PR diff for feature flags/);
});

test("every other PR runs against the fake, even when the machine's environment has the variable", async () => {
  const c = repo("web/src/pages/Run.tsx");
  const r = parseRecipe(recipe(ACCESS));
  process.env.MAC_PROVIDER_TOKEN = "from-the-machine";
  try {
    assert.ok((await prepare(c, r, [], keysFile(c))).ok);
  } finally {
    delete process.env.MAC_PROVIDER_TOKEN;
  }
  assert.equal(readFileSync(join(c.work, "seen"), "utf8"), "up saw nothing\n", "neither the machine nor a step's $GESPANN_ENV line hands the variable out");
  assert.deepEqual(JSON.parse(readFileSync(join(c.work, "access.json"), "utf8")), [{ name: "MAC_PROVIDER_TOKEN", about: "Mac sandbox provider", real: false, why: "the PR does not change its code" }]);
  writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "SKIP", summary: "nothing to test", checks: [], proof: [] }));
  assert.equal((await finish(c, r, 1000)).judged.access?.[0]?.real, false);
});

test("a PR from a fork gets no key, even when it changes the service's code: the key file is still deleted", async () => {
  const c = repo("orchestrator/src/sandbox/macos.rs");
  const r = parseRecipe(recipe(ACCESS));
  const file = keysFile(c);
  process.env.MAC_PROVIDER_TOKEN = "from-the-machine";
  try {
    assert.ok((await prepare(c, r, [], file, true)).ok);
  } finally {
    delete process.env.MAC_PROVIDER_TOKEN;
  }
  assert.equal(existsSync(file), false);
  assert.equal(readFileSync(join(c.work, "seen"), "utf8"), "up saw nothing\n");
  assert.deepEqual(JSON.parse(readFileSync(join(c.work, "access.json"), "utf8")), [{ name: "MAC_PROVIDER_TOKEN", about: "Mac sandbox provider", real: false, why: "the PR comes from a fork, which never gets the project's keys" }]);
  assert.equal(readFileSync(join(c.work, "run.log"), "utf8").includes(KEY), false);
});

test("without a key every PR runs against the fake; a CI runner's own environment counts as stored", () => {
  const a = parseRecipe(recipe(ACCESS)).access;
  assert.deepEqual(accessUses(a, {}, ["orchestrator/src/sandbox/macos.rs"]), [{ name: "MAC_PROVIDER_TOKEN", about: "Mac sandbox provider", real: false, why: "no key stored" }]);
  assert.equal(accessUses(a, { MAC_PROVIDER_TOKEN: KEY }, null)[0]?.real, false, "unreadable changes never hand the key out");
  const many = accessUses(a, { MAC_PROVIDER_TOKEN: KEY }, ["orchestrator/src/sandbox/a.rs", "orchestrator/src/sandbox/b.rs", "orchestrator/src/sandbox/c.rs", "orchestrator/src/sandbox/d.rs", "orchestrator/src/sandbox/e.rs"]);
  assert.equal(many[0]?.why, "the PR changes orchestrator/src/sandbox/a.rs, orchestrator/src/sandbox/b.rs, orchestrator/src/sandbox/c.rs and 2 more");
  assert.deepEqual(takeKeys(undefined, ["MAC_PROVIDER_TOKEN", "NONE"], { MAC_PROVIDER_TOKEN: KEY }), { MAC_PROVIDER_TOKEN: KEY });
  assert.deepEqual(takeKeys(join(tmpdir(), "gespann-no-such-keys.json"), ["MAC_PROVIDER_TOKEN"]), {});
});

test("prompts: setup and repair fake outside services and list them; the tester never blocks a check for running against a fake", () => {
  const setup = setupPrompt({ repo: "o/r", repoDir: "/r", projectDir: "/p", criteria: "" });
  assert.match(setup, /add an entry to the recipe's `access` list/);
  const repair = repairPrompt({ repo: "o/r", repoDir: "/r", projectDir: "/p", gaps: [{ expect: "run an iOS test", observed: "no Mac provider", fix: "a Mac provider" }] });
  assert.match(repair, /a Mac with Xcode/);
  assert.match(repair, /Only if not even a fake can stand in \(physical hardware/);
  const tester = testerPrompt({ repo: "o/r", pr: 1, head: "h", base: "b", url: "http://x", out: "/o", work: "/w", criteria: "", recipe: parseRecipe(recipe(ACCESS)) });
  assert.match(tester, /Outside services the copy fakes \(\/w\/access\.json says which of them run for real.*\): Mac sandbox provider \(MAC_PROVIDER_TOKEN\)/);
  assert.match(tester, /never block it just because the service is a fake/);
  assert.equal(testerPrompt({ repo: "o/r", pr: 1, head: "h", base: "b", url: "http://x", out: "/o", work: "/w", criteria: "", recipe: parseRecipe(recipe("")) }).includes("Outside services"), false);
});

test("the PR comment names what was faked and what ran for real", () => {
  assert.deepEqual(accessLines([]), []);
  const lines = accessLines([
    { name: "MAC_PROVIDER_TOKEN", about: "Mac sandbox provider", real: false, why: "no key stored" },
    { name: "STRIPE_KEY", about: "Stripe test account", real: true, why: "the PR changes src/pay.ts" },
  ]);
  assert.match(lines.join("\n"), /^\*\*Tested against a fake:\*\* Mac sandbox provider\. What the app does with this service was tested, not the real one/m);
  assert.match(lines.join("\n"), /^\*\*Real Stripe test account\*\* with the project's key: the PR changes src\/pay\.ts\./m);
});

test("the PR comment names the data the repair set up for the test, next to the fakes", () => {
  assert.deepEqual(dataLines([]), []);
  const data = [{ what: "an order placed under last year's tax rule", source: "src/orders/store.ts:40" }];
  const [, line] = dataLines(data);
  assert.match(line ?? "", /^\*\*Data set up for this test:\*\* an order placed under last year's tax rule \(`src\/orders\/store\.ts:40`\)\. gespann wrote this record straight into the copy/m);
  const body = renderComment({ outcome: "FAIL", judged: { outcome: "FAIL", problems: [], data, verdict: { verdict: "FAIL", summary: "s", checks: [], proof: [] } }, files: [], fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: "a".repeat(40), baseRef: "main" });
  assert.match(body, /Data set up for this test/);
  const none = renderComment({ outcome: "PASS", judged: { outcome: "PASS", problems: [], verdict: { verdict: "PASS", summary: "s", checks: [], proof: [] } }, files: [], fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: "a".repeat(40), baseRef: "main" });
  assert.doesNotMatch(none, /Data set up/);
});

test("API: the owner stores a key sealed, the project shows only its end, and removes it; others cannot", async () => {
  const config = loadConfig({ DATA_DIR: "/tmp/gespann-test-data" });
  const db = new Db(":memory:");
  const server = createApp({ config, db, github: () => { throw new Error("no github in this test"); }, githubReady: () => false });
  const owner = db.upsertUser({ github_id: 1, login: "tobi", name: "T", avatar: null });
  const mate = db.upsertUser({ github_id: 2, login: "mate", name: "M", avatar: null });
  for (const u of [owner, mate]) db.setRepos(u.id, [{ repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  db.createSession("o".repeat(64), owner.id);
  db.createSession("m".repeat(64), mate.id);
  const p = db.createProject({ owner_id: owner.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  db.updateProject(p, { recipe: recipe(ACCESS) });
  const as = (s: string) => ({ Cookie: `gs=${s.repeat(64)}`, "x-gespann": "1" });
  const post = (path: string, body: unknown, who = "o") => server.request(`/api${path}`, { method: "POST", headers: { ...as(who), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const detail = async () => (await (await server.request(`/api/projects/${p}`, { headers: as("o") })).json()) as { access: unknown[] };

  assert.deepEqual((await detail()).access, [{ name: "MAC_PROVIDER_TOKEN", about: "Mac sandbox provider", paths: ["orchestrator/src/sandbox/**"], listed: true, key: null }]);
  assert.equal((await post(`/projects/${p}/access/MAC_PROVIDER_TOKEN`, { key: KEY }, "m")).status, 403, "only the owner, whose runs use it");
  assert.equal((await post(`/projects/${p}/access/mac`, { key: KEY })).status, 400);
  assert.equal((await post(`/projects/${p}/access/MAC_PROVIDER_TOKEN`, { key: "  " })).status, 400);
  assert.equal((await post(`/projects/${p}/access/MAC_PROVIDER_TOKEN`, { key: "short" })).status, 400, "short values could not be kept out of logs");
  const saved = await post(`/projects/${p}/access/MAC_PROVIDER_TOKEN`, { key: `  ${KEY}\n` });
  assert.deepEqual(await saved.json(), { ok: true, hint: "…6789" });
  const sealed = db.sql.prepare("select sealed from project_access where project_id = ?").get(p) as { sealed: string };
  assert.equal(sealed.sealed.includes(KEY), false);
  assert.equal(open(config.sessionSecret, sealed.sealed), KEY, "sealed as the orchestrator opens it");
  const shown = await detail();
  assert.equal(JSON.stringify(shown).includes(KEY), false, "the key never leaves the server");
  assert.deepEqual((shown.access[0] as { key: { hint: string } }).key.hint, "…6789");
  // A key for a service the recipe dropped stays visible, so it can be removed.
  db.updateProject(p, { recipe: recipe("") });
  assert.deepEqual((await detail()).access, [{ name: "MAC_PROVIDER_TOKEN", about: "", paths: [], listed: false, key: (shown.access[0] as { key: unknown }).key }]);
  assert.equal((await post(`/projects/${p}/access/MAC_PROVIDER_TOKEN/remove`, {}, "m")).status, 403);
  assert.equal((await post(`/projects/${p}/access/MAC_PROVIDER_TOKEN/remove`, {})).status, 200);
  assert.deepEqual((await detail()).access, []);
  // A service behind the recording proxy: the page says when its key reaches the real service.
  db.updateProject(p, { recipe: recipe(`${ACCESS}    proxy: { preset: anthropic, budget: 7 }\n`) });
  assert.deepEqual(((await detail()).access[0] as { proxy: unknown }).proxy, { live: "miss", budget: 7, upstream: "https://api.anthropic.com" });
});

test("a managed run uses the approved service list even when the recipe proposes a new service", async () => {
  const c = repo("orchestrator/src/sandbox/macos.rs");
  const file = join(c.root, "project-keys.json");
  writeFileSync(file, JSON.stringify({ policy: { access: [], uses: [], grant: [], instruction: "Review the policy on the default branch." }, keys: {} }));
  assert.ok((await prepare(c, parseRecipe(recipe(ACCESS)), [], file)).ok);
  assert.deepEqual(JSON.parse(readFileSync(join(c.work, "access.json"), "utf8")), []);
  assert.equal(readFileSync(join(c.work, "seen"), "utf8"), "up saw nothing\n");
});

test("lite reads the local default branch policy even when the first run targets another branch", async () => {
  const c = repo("lib/file.ts");
  const { localPolicySource } = await import("../src/server/local.ts");
  git(c.root, "branch", "release", c.base);
  git(c.root, "switch", "-qc", "feature");
  mkdirSync(join(c.root, ".gespann"));
  writeFileSync(join(c.root, ".gespann", "verify.yml"), recipe(ACCESS));
  git(c.root, "add", ".gespann");
  git(c.root, "commit", "-qm", "proposed policy");
  const sha = git(c.root, "rev-parse", "HEAD");
  const source = () => localPolicySource(c.root, c.root, "release", c.base, sha);
  assert.equal(await (await source()).recipe(), null);
  assert.deepEqual(await (await source()).changed(), [".gespann/verify.yml", "lib/file.ts"]);
  // A run an older server queued has no recorded target: the target branch's tip on the host, recorded once.
  const pinned: string[] = [];
  const unpinned = await localPolicySource(c.root, c.root, "release", null, sha, (t) => (pinned.push(t), t));
  assert.deepEqual(await unpinned.changed(), [".gespann/verify.yml", "lib/file.ts"]);
  assert.deepEqual(pinned, [c.base]);
  git(c.root, "switch", "-q", "main");
  git(c.root, "merge", "--ff-only", "feature");
  assert.deepEqual(parseRecipe((await (await source()).recipe())!).access, parseRecipe(recipe(ACCESS)).access);
});

test("a keyless run from an older worker says the approved policy is not in force; a fork's empty file says nothing", async () => {
  for (const fork of [false, true]) {
    const c = repo("orchestrator/src/sandbox/macos.rs");
    const file = join(c.root, "keys.json");
    writeFileSync(file, "{}");
    const prepared = await prepare(c, parseRecipe(recipe(ACCESS)), [], file, fork);
    assert.ok(prepared.ok);
    if (fork) assert.doesNotMatch(prepared.accessNotice ?? "", /not in force/);
    else assert.match(prepared.accessNotice ?? "", /approved key policy is not in force for this run/);
  }
});

test("when the server did not answer the policy, a service the PR changes is withheld and a PASS on its fake becomes BLOCKED", async () => {
  const PNG = Buffer.from("89504e470d0a1a0a0000000d", "hex");
  const passed = (c: RunContext) => {
    writeFileSync(join(c.out, "a.png"), PNG);
    writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "PASS", summary: "Works.", checks: [{ expect: "Mac starts", observed: "started", result: "pass", proof: ["a.png"] }], proof: ["a.png"] }));
  };
  const withheld = (c: RunContext) => {
    const file = join(c.root, "keys.json");
    writeFileSync(file, JSON.stringify({ withheld: "gespann's server did not answer the approved key policy (timeout)", stored: ["MAC_PROVIDER_TOKEN"] }));
    return file;
  };
  const r = parseRecipe(recipe(ACCESS));
  // The PR changes the service's code: the key it would have been a candidate for was withheld.
  const changed = repo("orchestrator/src/sandbox/macos.rs");
  const prepared = await prepare(changed, r, [], withheld(changed));
  assert.ok(prepared.ok);
  assert.match(prepared.accessNotice ?? "", /No project key in this run: gespann's server did not answer the approved key policy \(timeout\)\. A check that needs a real outside service is blocked; rerun when the server answers\./);
  assert.equal(readFileSync(join(changed.work, "seen"), "utf8"), "up saw nothing\n");
  const [use] = JSON.parse(readFileSync(join(changed.work, "access.json"), "utf8"));
  assert.deepEqual([use.real, use.withheld], [false, true]);
  passed(changed);
  const blocked = await finish(changed, r, 1000);
  assert.equal(blocked.outcome, "BLOCKED", "a fake answer alone cannot establish PASS for a service whose key was withheld");
  assert.match(blocked.judged.problems.join(), /Mac sandbox provider \(MAC_PROVIDER_TOKEN\) ran as a fake: .*rerun when it answers/);
  // An independent failure stays a failure.
  const failing = repo("orchestrator/src/sandbox/macos.rs");
  assert.ok((await prepare(failing, r, [], withheld(failing))).ok);
  writeFileSync(join(failing.out, "a.png"), PNG);
  writeFileSync(join(failing.out, "verdict.json"), JSON.stringify({ verdict: "FAIL", summary: "Broken.", checks: [{ expect: "Mac starts", observed: "crashed", result: "fail", proof: ["a.png"] }], proof: ["a.png"] }));
  assert.equal((await finish(failing, r, 1000)).outcome, "FAIL");
  // A PR that does not touch the service runs its fake as any run does, and its PASS stands.
  const other = repo("web/src/pages/Run.tsx");
  assert.ok((await prepare(other, r, [], withheld(other))).ok);
  assert.equal(JSON.parse(readFileSync(join(other.work, "access.json"), "utf8"))[0].withheld, undefined);
  passed(other);
  assert.equal((await finish(other, r, 1000)).outcome, "PASS");
});
