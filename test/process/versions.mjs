// Mixed versions (docs/self-host.md#upgrading): the real server, worker and sandbox runner of this checkout
// ("new") and of the previous release ("old": TEST_OLD_ROOT, a checkout with its node_modules, and
// TEST_OLD_ORCHESTRATOR, its worker binary; scripts/version-matrix.sh builds both from origin/main).
// Every combination, with and without stored keys: no run stops, the old runner never gets a key file it
// cannot read, the approved list applies only when all three are new, and the run says which rules applied.
// What decides is the server's announcement and the runner the worker installs (GESPANN_REF, read from the
// runner's source by the worker: source.mjs), never an answer of the sandbox; the last tests make the sandbox
// lie and check that nothing changes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { root, until } from "./child.mjs";
import { recipe, world } from "./world.mjs";

const NEW = fileURLToPath(root);
const OLD = process.env.TEST_OLD_ROOT;
const OLD_WORKER = process.env.TEST_OLD_ORCHESTRATOR;

/** The approved list: committed on the default branch. Only SHOP_KEY, only for cart.html. */
const approved = recipe + 'access: [{ name: SHOP_KEY, about: Shop, paths: ["cart.html"] }]\n';
/** What the pull request's own recipe asks for: both stored keys, for any file. */
const proposed = [{ name: "SHOP_KEY", about: "Shop", paths: ["**"] }, { name: "OTHER_KEY", about: "Other", paths: ["**"] }];

/** The real `prepare` of that runner on the key file the worker wrote: what the app saw, what prepare said. */
function runPrepare(runnerRoot, keys) {
  const dir = mkdtempSync(join(tmpdir(), "gespann-runner-"));
  try {
    const file = join(dir, "keys.json");
    writeFileSync(file, JSON.stringify(keys));
    const driver = fileURLToPath(new URL("runner-prepare.mjs", import.meta.url));
    const r = spawnSync(process.execPath, [driver, runnerRoot, file, JSON.stringify(proposed), dir], { encoding: "utf8", env: { PATH: process.env.PATH } });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return JSON.parse(r.stdout.trim().split("\n").at(-1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const rows = [];
for (const server of ["old", "new"]) {
  for (const worker of ["old", "new"]) {
    for (const runner of ["old", "new"]) {
      for (const keys of [true, false]) rows.push({ server, worker, runner, keys });
    }
  }
}

const missing = !OLD || !OLD_WORKER ? "needs TEST_OLD_ROOT and TEST_OLD_ORCHESTRATOR (scripts/version-matrix.sh)" : false;

test("mixed versions never stop a run; only server, worker and runner all new enforce the approved list", { skip: missing, concurrency: 4 }, async (t) => {
  const name = (row) => `server ${row.server}, worker ${row.worker}, runner ${row.runner}, ${row.keys ? "stored keys" : "no keys"}`;
  // TEST_VERSION_ROWS=<regex> runs only the matching rows, e.g. while debugging one.
  const only = process.env.TEST_VERSION_ROWS ? new RegExp(process.env.TEST_VERSION_ROWS) : null;
  await Promise.all(rows.filter((row) => !only || only.test(name(row))).map((row) =>
    t.test(name(row), { timeout: 150_000 }, async (t) => {
      const roots = { old: OLD, new: NEW };
      const enforced = row.server === "new" && row.worker === "new" && row.runner === "new";
      const w = await world(t, {
        outcomes: ["PASS"], accessRecipe: approved, keyless: !row.keys,
        // The installation's runner: GESPANN_REF names this checkout ("main") or the previous release's.
        runnerRefs: { main: NEW, "old-release": OLD }, runnerRef: row.runner === "old" ? "old-release" : "main",
        serverRoot: roots[row.server], ...(row.worker === "old" && { workerBinary: OLD_WORKER }),
      });
      await w.server();
      await w.gh.send(w.origin);
      await until(() => w.job(), "webhook to enqueue the job");
      await w.worker();
      const job = await until(() => {
        const j = w.job();
        return j?.finished && j;
      }, "the run to finish", 120_000);
      assert.equal(job.status, "done", job.log);
      assert.equal(w.run().outcome, "PASS");
      assert.doesNotMatch(job.log, /versions do not match|stopped before any project key/);

      const file = w.sb.prepares[0]?.access;
      assert.ok(file, "the worker wrote a key file");
      // The old runner never gets the new format: it would run every service as a fake without a word.
      if (row.runner === "old" || !enforced) assert.equal(file.policy, undefined, JSON.stringify(file));
      const app = runPrepare(roots[row.runner], file);
      assert.equal(app.prepared.ok, true);
      const legacyEnv = row.keys ? "SHOP=GESPANN_FIXTURE_SHOP OTHER=GESPANN_FIXTURE_OTHER" : "SHOP= OTHER=";
      assert.equal(app.seen, enforced ? (row.keys ? "SHOP=GESPANN_FIXTURE_SHOP OTHER=" : "SHOP= OTHER=") : legacyEnv);

      // What the run says about the rules that applied.
      const said = `${job.log}\n${app.prepared.accessNotice ?? ""}`;
      if (enforced) {
        assert.match(app.prepared.accessNotice ?? "", /^Key policy in force: the access list in \.gespann\/verify\.yml on main\./);
      } else {
        assert.doesNotMatch(said, /Key policy in force/, "never claims a protection that is not in force");
      }
      if (row.worker === "new" && !enforced) {
        const why = row.server === "old"
          ? "the gespann server is older than this worker"
          : `the runner this worker installs (GESPANN_REF old-release (commit ${w.source.commits["old-release"].slice(0, 12)})) is older than the worker`;
        assert.ok(job.log.includes(`key rules from the pull request still apply in this run: ${why}`), job.log);
      }
      // The worker never asks the sandbox which runner it has.
      assert.ok(!w.sb.execs.some((c) => /access-format|gespann --version/.test(c)), "no version question to the sandbox");
      if (row.server === "new" && row.worker === "old") {
        assert.equal(w.run().access_mode, "legacy-worker");
        assert.match(job.log, /Key rules from the pull request still apply until the worker is upgraded/);
      }
      // Also without stored keys: a new runner says it when an older part handed keys out the old way.
      if (row.runner === "new" && !enforced) assert.match(app.prepared.accessNotice ?? "", /approved key policy is not in force/);
    })));
});

test("a setup by the real worker only proposes: the approved list stays until a manager approves", { timeout: 150_000 }, async (t) => {
  const w = await world(t, {
    outcomes: [], accessRecipe: approved,
    seed(db, project) {
      db.updateProject(project, { setup: "queued", active: 0, access_recipe: approved, access_origin: "manager", access_by: 1 });
      db.enqueue(project, "setup");
    },
  });
  await w.server();
  await w.worker();
  const setup = await until(() => w.sql.prepare("select * from jobs where kind = 'setup' and finished is not null").get(), "the setup to finish", 120_000);
  assert.equal(setup.status, "done", setup.log);
  const p = w.sql.prepare("select setup, recipe, access_recipe, access_origin from projects where id = ?").get(w.project);
  assert.equal(p.setup, "ready");
  assert.notEqual(p.recipe, approved, "the setup saved its own recipe: a proposal");
  assert.equal(p.access_recipe, approved, "the approved list stays the manager's");
  assert.equal(p.access_origin, "manager");
});

test("a sandbox that claims an old runner in every way it can gets the approved policy all the same", { timeout: 150_000 }, async (t) => {
  // Code of an earlier pull request, running as the sandbox user, answers the install, every version question
  // and prepare's result as an old runner would. The worker decides from GESPANN_REF and the runner's source.
  const w = await world(t, { outcomes: ["PASS"], accessRecipe: approved, hostile: true });
  await w.server();
  await w.gh.send(w.origin);
  await until(() => w.job(), "webhook to enqueue the job");
  await w.worker();
  const job = await until(() => {
    const j = w.job();
    return j?.finished && j;
  }, "the run to finish", 120_000);
  assert.equal(job.status, "done", job.log);
  const file = w.sb.prepares[0]?.access;
  assert.ok(file?.policy, `the approved policy, not a plain key map: ${JSON.stringify(file)}`);
  assert.deepEqual(file.keys, { SHOP_KEY: "GESPANN_FIXTURE_SHOP" }, "only the granted key enters the sandbox");
  assert.deepEqual(file.policy.grant, ["SHOP_KEY"]);
  assert.doesNotMatch(job.log, /key rules from the pull request still apply in this run/);
  assert.ok(w.source.reads.includes("src/verify/access.ts"), "the worker read the installed runner's format from its source");
  // The install fetched exactly the commit the worker checked.
  const install = [...w.sb.processes.values()].find((p) => p.command.includes(".gespann-installed"));
  assert.ok(install?.command.includes(w.source.commits.main), install?.command);
  assert.ok(!w.sb.execs.some((c) => /access-format|gespann --version/.test(c)), "no version question to the sandbox");
});

test("a runner the worker cannot establish gets the approved policy, which hands out less, never more", { timeout: 150_000 }, async (t) => {
  const w = await world(t, { outcomes: ["PASS"], accessRecipe: approved, hostile: true, runnerRef: "not-a-branch" });
  await w.server();
  await w.gh.send(w.origin);
  await until(() => w.job(), "webhook to enqueue the job");
  await w.worker();
  const job = await until(() => {
    const j = w.job();
    return j?.finished && j;
  }, "the run to finish", 120_000);
  assert.equal(job.status, "done", job.log);
  const file = w.sb.prepares[0]?.access;
  assert.ok(file?.policy, JSON.stringify(file));
  assert.deepEqual(file.keys, { SHOP_KEY: "GESPANN_FIXTURE_SHOP" });
  assert.match(job.log, /could not establish which runner GESPANN_REF not-a-branch installs .*: this run gets the approved key policy/);
});
