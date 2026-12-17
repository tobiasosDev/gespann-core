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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { a, c } from "./github.mjs";
import { concurrency, root, until } from "./child.mjs";
import { recipe, world } from "./world.mjs";

// One suite so its tests overlap (child.mjs: concurrency); the body keeps its indentation.
describe("mixed versions", { concurrency }, () => {


const NEW = fileURLToPath(root);
const OLD = process.env.TEST_OLD_ROOT;
const OLD_WORKER = process.env.TEST_OLD_ORCHESTRATOR;

/** The approved list: committed on the default branch. Only SHOP_KEY, only for cart.html. */
const approved = recipe + 'access: [{ name: SHOP_KEY, about: Shop, paths: ["cart.html"] }]\n';
/** What the pull request's own recipe asks for: both stored keys, for any file. */
const proposed = [{ name: "SHOP_KEY", about: "Shop", paths: ["**"] }, { name: "OTHER_KEY", about: "Other", paths: ["**"] }];

/** The real `prepare` of that runner on the key file the worker wrote: what the app saw, what prepare said. */
function runPrepare(runnerRoot, keys, access = proposed, verdict) {
  const dir = mkdtempSync(join(tmpdir(), "gespann-runner-"));
  try {
    const file = join(dir, "keys.json");
    writeFileSync(file, JSON.stringify(keys));
    const driver = fileURLToPath(new URL("runner-prepare.mjs", import.meta.url));
    const r = spawnSync(process.execPath, [driver, runnerRoot, file, JSON.stringify(access), dir, ...(verdict ? [JSON.stringify(verdict)] : [])], { encoding: "utf8", env: { PATH: process.env.PATH, TMPDIR: tmpdir() } });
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
// CI builds the previous release (.buildkite/jobs/orchestrator.sh): there the matrix fails instead of skipping.
// From 2026-12-04 to 2026-12-17 a missing TEST_OLD_ROOT skipped it on every build, and every build went green.
if (process.env.CI && missing) throw new Error(`${missing}: CI must build the previous release`);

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
      if (enforced && row.keys) {
        assert.match(app.prepared.accessNotice ?? "", /^Key policy in force: the access list in \.gespann\/verify\.yml on main\./);
      } else {
        assert.doesNotMatch(said, /Key policy in force/, "never claims a protection that is not in force");
      }
      if (row.worker === "new" && !row.keys) {
        assert.match(job.log, /no stored keys/i);
        assert.equal(w.gh.policyReads, 0);
      }
      if (row.worker === "new" && row.keys && !enforced) {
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
      if (row.runner === "new" && !enforced && (row.keys || row.worker === "old")) assert.match(app.prepared.accessNotice ?? "", /approved key policy is not in force/);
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

/**
 * Setups during an upgrade: the previous and the current server may answer side by side on one database for a
 * while, a rollback restarts the previous one, and the worker may be either release. A setup's list counts as
 * approved by itself in exactly one case: the current server recorded that a project manager started it (adding
 * the project asks for its first setup) and the current worker saved its recipe with the job. Every other setup
 * only proposes, and the Setup page asks a manager to approve the proposal with one click.
 */
const OWNER_SESSION = "o".repeat(64);
const MEMBER_SESSION = "m".repeat(64);
// Both are GitHub admins of the repository: only an admin adds a project or starts a setup on the current server.
// The owner adds it, so only the owner's setup approves the list; the member's only proposes.
const shop = { repo_id: 42, installation_id: 9, account: "example", full_name: "example/shop", private: false, default_branch: "main", role: "manage" };

/**
 * The previous server, with the owner and the member signed in on it. A server from before hashed sessions (#213)
 * finds a session only by the cookie's own value, which the current server stores only hashed (and hashes at every
 * start): after a rollback to such a server everyone signs in again (docs/self-host.md#upgrading).
 */
async function previousServer(w, roots) {
  const server = await w.server({ root: roots.old });
  w.write((db) => {
    const expires = new Date(Date.now() + 86_400_000).toISOString();
    for (const [session, login] of [[OWNER_SESSION, "owner"], [MEMBER_SESSION, "member"]]) {
      db.prepare("insert or replace into sessions (id, user_id, created, expires) select ?, id, ?, ? from users where login = ?").run(session, new Date().toISOString(), expires, login);
    }
  });
  return server;
}

async function api(w, origin, method, path, session, body) {
  // A change on the current server needs a repository list read in the last 5 seconds (app.ts: access). The
  // fixture has no GitHub token to read it again, so every change comes right after a sign-in.
  if (method !== "GET") w.write((db) => db.prepare("update users set repos_synced = ?").run(new Date().toISOString()));
  const res = await fetch(`${origin}/api${path}`, {
    method,
    headers: { cookie: `gs=${session}`, "x-gespann": "1", ...(body !== undefined && { "content-type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, `${method} ${path}: ${text}`);
  return JSON.parse(text);
}

const flows = {
  // Rows of the rollout table: who acts on which server, what restarts, and with which workers the list is
  // approved without a click (`approved`); with every other worker it is a proposal.
  "manager adds the project on the new server": { approved: ["new"], async run(w, roots, worker) {
    const server = await w.server({ root: roots.new });
    const { id } = await api(w, server.origin, "POST", "/projects", OWNER_SESSION, { installation: 9, repo: 42 });
    await worker();
    return { id, read: server.origin };
  } },
  "manager adds the project on the previous server after the migration": { approved: [], async run(w, roots, worker) {
    const old = await previousServer(w, roots);
    const { id } = await api(w, old.origin, "POST", "/projects", OWNER_SESSION, { installation: 9, repo: 42 });
    await worker();
    await setupDone(w);
    await old.stop();
    return { id, read: (await w.server({ root: roots.new })).origin };
  } },
  "manager adds on the new server, the agent is ready only after the previous server restarted": { approved: [], async run(w, roots, worker) {
    w.write((db) => db.prepare("update users set codex_state = 'none' where id = 1").run());
    const server = await w.server({ root: roots.new });
    const { id } = await api(w, server.origin, "POST", "/projects", OWNER_SESSION, { installation: 9, repo: 42 });
    assert.equal(w.sql.prepare("select count(*) as n from jobs where kind = 'setup'").get().n, 0, "no agent yet: the setup waits");
    await server.stop();
    w.write((db) => db.prepare("update users set codex_state = 'connected' where id = 1").run());
    // The previous server's start-up queues the setup of every owner whose agent is ready.
    const old = await previousServer(w, roots);
    await until(() => w.sql.prepare("select 1 from jobs where kind = 'setup'").get(), "the previous server to queue the setup");
    await worker();
    await setupDone(w);
    await old.stop();
    return { id, read: (await w.server({ root: roots.new })).origin };
  } },
  "previous and new server side by side: added on the new one, the worker reports to the previous one": { approved: ["new"], async run(w, roots, worker) {
    await previousServer(w, roots);
    const beside = await w.server({ root: roots.new, beside: true });
    const { id } = await api(w, beside.origin, "POST", "/projects", OWNER_SESSION, { installation: 9, repo: 42 });
    await worker();
    return { id, read: beside.origin };
  } },
  "restarts previous → new → previous → new around the setup": { approved: [], async run(w, roots, worker) {
    let server = await previousServer(w, roots);
    const { id } = await api(w, server.origin, "POST", "/projects", OWNER_SESSION, { installation: 9, repo: 42 });
    await server.stop();
    server = await w.server({ root: roots.new });
    await server.stop();
    server = await previousServer(w, roots);
    await worker();
    await setupDone(w);
    await server.stop();
    server = await w.server({ root: roots.new });
    return { id, read: server.origin };
  } },
  "a member explicitly starts the first setup on the new server": { approved: [], async run(w, roots, worker) {
    // The project exists (its owner added it before an agent was ready); the member starts its setup.
    w.write((db) => db.prepare("update users set codex_state = 'none' where id = 1").run());
    const server = await w.server({ root: roots.new });
    const { id } = await api(w, server.origin, "POST", "/projects", OWNER_SESSION, { installation: 9, repo: 42 });
    w.write((db) => db.prepare("update users set codex_state = 'connected' where id = 1").run());
    await api(w, server.origin, "POST", `/projects/${id}/setup`, MEMBER_SESSION, {});
    await worker();
    return { id, read: server.origin };
  } },
  // The review's cases: explicit starts on the previous server record nothing, whoever starts them.
  "a member explicitly starts the first setup on the previous server": { approved: [], async run(w, roots, worker) {
    w.write((db) => db.prepare("update users set codex_state = 'none' where id = 1").run());
    let server = await w.server({ root: roots.new });
    const { id } = await api(w, server.origin, "POST", "/projects", OWNER_SESSION, { installation: 9, repo: 42 });
    await server.stop();
    w.write((db) => db.prepare("update users set codex_state = 'connected' where id = 1").run());
    server = await previousServer(w, roots);
    // The previous server's start-up may queue the owner's setup itself; the member's start then joins it.
    await api(w, server.origin, "POST", `/projects/${id}/setup`, MEMBER_SESSION, {});
    await worker();
    await setupDone(w);
    await server.stop();
    return { id, read: (await w.server({ root: roots.new })).origin };
  } },
  "after a failed setup, a manager explicitly starts one on the previous server": { approved: [], async run(w, roots, worker) {
    const { id, server } = await failedFirstSetup(w, roots);
    await server.stop();
    const old = await previousServer(w, roots);
    await api(w, old.origin, "POST", `/projects/${id}/setup`, OWNER_SESSION, {});
    await worker();
    await setupDone(w);
    await old.stop();
    return { id, read: (await w.server({ root: roots.new })).origin };
  } },
  "after a failed setup, a manager explicitly starts one on the new server": { approved: ["new"], async run(w, roots, worker) {
    const { id, server } = await failedFirstSetup(w, roots);
    await api(w, server.origin, "POST", `/projects/${id}/setup`, OWNER_SESSION, {});
    await worker();
    return { id, read: server.origin };
  } },
};

/** The owner added the project on the new server and its first setup failed; nothing is approved. */
async function failedFirstSetup(w, roots) {
  w.write((db) => db.prepare("update users set codex_state = 'none' where id = 1").run());
  const server = await w.server({ root: roots.new });
  const { id } = await api(w, server.origin, "POST", "/projects", OWNER_SESSION, { installation: 9, repo: 42 });
  w.write((db) => {
    db.prepare("update users set codex_state = 'connected' where id = 1").run();
    db.prepare("insert into jobs (project_id, kind, status, created, started, finished) values (?, 'setup', 'failed', ?, ?, ?)").run(id, ...Array(3).fill(new Date().toISOString()));
    db.prepare("update projects set setup = 'failed' where id = ?").run(id);
  });
  return { id, server };
}

async function setupDone(w) {
  return await until(() => {
    const j = w.sql.prepare("select * from jobs where kind = 'setup' and status != 'failed' and finished is not null").get();
    return j && w.sql.prepare("select 1 from outbox where kind = 'ended' and done is not null").get() && j;
  }, "the setup to finish and its end to be reported", 120_000);
}

test("a setup's list is approved without a click only with the current server and worker; every other rollout state asks for one click", { skip: missing, concurrency: 4 }, async (t) => {
  const only = process.env.TEST_VERSION_ROWS ? new RegExp(process.env.TEST_VERSION_ROWS) : null;
  const cases = Object.entries(flows).flatMap(([name, flow]) => ["old", "new"].map((worker) => ({ name: `${name}, ${worker} worker`, flow, worker })));
  await Promise.all(cases.filter((c) => !only || only.test(c.name)).map((c) =>
    t.test(c.name, { timeout: 180_000 }, async (t) => {
      const roots = { old: OLD, new: NEW };
      const w = await world(t, {
        // The setup saves a recipe with an access list, so it has something to approve.
        outcomes: [], setupRecipe: approved,
        seed(db, project) {
          // A fresh installation: nothing added yet. The owner and a member can see the repository.
          db.sql.prepare("delete from projects where id = ?").run(project);
          db.setRepos(1, [shop]);
          db.createSession(OWNER_SESSION, 1);
          const member = db.upsertUser({ github_id: 5, login: "member", name: null, avatar: null });
          db.setRepos(member.id, [shop]);
          db.createSession(MEMBER_SESSION, member.id);
        },
      });
      const { id, read } = await c.flow.run(w, roots, (opts = {}) => w.worker({ ...opts, ...(c.worker === "old" && { binary: OLD_WORKER }) }));
      const job = await setupDone(w);
      assert.equal(job.status, "done", job.log);
      // What the owner sees on the current server's Setup page; reading it settles a first setup that ended.
      const page = await api(w, read, "GET", `/projects/${id}`, OWNER_SESSION);
      const p = w.sql.prepare("select recipe, access_recipe, access_origin, access_by from projects where id = ?").get(id);
      assert.ok(p.recipe, "the setup saved its recipe");
      if (c.flow.approved.includes(c.worker)) {
        assert.deepEqual([p.access_recipe, p.access_origin, p.access_by], [p.recipe, "first-setup", 1], JSON.stringify(page.access_policy));
        assert.equal(page.access_policy.by, "owner");
        return;
      }
      assert.deepEqual([p.access_recipe, p.access_origin, p.access_by], [null, null, null], "only proposes");
      // One click on the Setup page approves it.
      assert.ok(page.access_policy.proposed, JSON.stringify(page.access_policy));
      await api(w, read, "POST", `/projects/${id}/access-approve`, OWNER_SESSION, { token: page.access_policy.proposed.token });
      const clicked = w.sql.prepare("select access_recipe, access_origin, access_by from projects where id = ?").get(id);
      assert.deepEqual([clicked.access_recipe, clicked.access_origin, clicked.access_by], [p.recipe, "manager", 1]);
    })));
});

for (const [failure, reason] of [[503, /repository unavailable.*Rerun/], [403, /permission denied.*Contents read/], [429, /rate limit.*Rerun/], ["slow", /timeout.*Rerun/]]) {
  test(`policy ${failure} publishes one BLOCKED verdict before taking a sandbox`, { timeout: 40_000 }, async (t) => {
    const w = await world(t, { outcomes: ["PASS"], accessRecipe: approved, policyDown: () => failure === "slow" ? new Promise(() => {}) : failure });
    await w.server();
    await w.gh.send(w.origin);
    await until(() => w.job(), "queued run");
    const start = performance.now();
    await w.worker();
    const job = await until(() => w.job()?.finished && w.job(), "blocked run", 20_000);
    assert.ok(performance.now() - start < 14_000, "the policy decision has only 10 seconds");
    assert.equal(job.status, "done", job.log);
    const run = w.run();
    const { verdict } = JSON.parse(run.verdict);
    assert.deepEqual([run.outcome, verdict.verdict], ["BLOCKED", "BLOCKED"]);
    assert.match(verdict.summary, /could not read which keys/);
    assert.match(verdict.summary, reason);
    assert.deepEqual(JSON.parse(readFileSync(join(w.dir, "runs", String(run.id), "verdict.json"))), verdict);
    await until(() => w.gh.comments.some((c) => c.includes(verdict.summary)), "published comment");
    assert.ok([...w.gh.checks.values()].some((c) => c.output.summary.includes(verdict.summary)));
    assert.equal(job.started, null, "the provider lane was never taken");
    assert.equal(w.gh.policyReads, 1);
    assert.equal(w.sb.boxes.size, 0);
    assert.equal(w.sql.prepare("select count(*) as n from sandbox_intervals").get().n, 0);
    assert.equal(w.sql.prepare("select count(*) as n from runs").get().n, 1);
  });
}

// Use the real prepare and finish on the worker's actual key file, then give its output to the
// real worker. Each row checks the published result after any repair, merge or base comparison.
const passed = { expect: "Cart total", observed: "Visible", result: "pass", proof: ["cart.png"] };
const failed = { expect: "Receipt opens", observed: "Unavailable", result: "fail", proof: ["cart.png"] };
const checked = (verdict, ...checks) => ({ verdict, checks, summary: "Cart test", proof: ["cart.png"] });
const cases = [
  ["nothing withheld", true, "cart.html", [checked("PASS", passed)], "PASS"],
  ["withheld but untouched", false, "other.html", [checked("PASS", passed)], "PASS"],
  ["touched with passing checks", false, "cart.html", [checked("PASS", passed)], "BLOCKED"],
  ["touched with real failure", false, "cart.html", [checked("FAIL", passed, failed)], "FAIL"],
  ["touched with failure confirmed on base", false, "cart.html", [checked("FAIL", passed, { ...failed, pre_existing: "Also broken on base" }), checked("FAIL", { ...failed, same: true })], "BLOCKED"],
  ["touched after repair", false, "cart.html", [checked("BLOCKED", passed, { expect: "Receipt opens", result: "blocked", observed: "Missing data", fix: "Seed a cart", gap: "data" }), checked("PASS", { ...passed, expect: "Receipt opens" })], "BLOCKED"],
];
for (const [row, grant, path, attempts, expected] of cases) {
  for (const old of [false, true]) {
    test(`key coverage: ${row}, ${old ? "previous" : "current"} worker`, { skip: old && missing, timeout: 120_000 }, async (t) => {
      const requested = [{ name: "SHOP_KEY", about: "Shop", paths: [path] }];
      const w = await world(t, {
        accessRecipe: grant ? approved : recipe, outcomes: attempts,
        seed(db, project) { db.updateProject(project, { recipe: recipe + `access: ${JSON.stringify(requested)}\n` }); },
        finishVerdict(keys, verdict) {
          const afterRepair = row === "touched after repair" && verdict === attempts[1];
          return runPrepare(NEW, keys, afterRepair ? [] : requested, verdict).result;
        },
        ...(old && { workerBinary: OLD_WORKER }),
      });
      await w.server();
      await w.gh.send(w.origin);
      await until(() => w.job(), "queued run");
      await w.worker();
      const job = await until(() => w.job()?.finished && w.job(), "finished run", 110_000);
      const run = w.run();
      const outcome = old && expected === "BLOCKED" ? "PASS" : expected;
      assert.equal(run.outcome, outcome, job.log);
      assert.equal(w.sb.testers.length, attempts.length, job.log);
      assert.equal(JSON.parse(run.verdict).outcome, outcome);
      const artifact = JSON.parse(readFileSync(join(w.dir, "runs", String(run.id), "verdict.json")));
      assert.deepEqual(artifact.checks, JSON.parse(run.verdict).verdict.checks);
      if (outcome === "BLOCKED") {
        assert.equal(artifact.verdict, "BLOCKED");
        assert.ok(artifact.checks.some((c) => c.result === "blocked" && c.observed.includes("ran as a fake")));
      }
    });
  }
}

// The default branch's recipe as a server older or newer than the runner reads it. The server reads only `access`:
// a field it does not know elsewhere changes nothing. A recipe it cannot read is a decision: no key, the run goes
// on, and a touched keyed service ends BLOCKED with what to correct, never "Rerun".
const broken = "version: 1\naccess: [\n";
const otherList = [{ name: "SHOP_KEY", about: "Shop", paths: ["other.html"] }];
const unreadCases = [
  ["the default branch's list", approved, null, "PASS"],
  ["the same list with a top-level field this server does not know", approved + "futureField: 1\n", null, "PASS"],
  ["invalid YAML on the default branch; the PR repairs it and touches the keyed service", broken, approved, "BLOCKED"],
  ["invalid YAML on the default branch; the PR repairs it and touches no keyed service", broken, recipe + `access: ${JSON.stringify(otherList)}\n`, "PASS"],
];
for (const [row, onMain, atHead, expected] of unreadCases) {
  test(`committed recipe: ${row}`, { timeout: 120_000 }, async (t) => {
    const requested = atHead?.includes("other.html") ? otherList : [{ name: "SHOP_KEY", about: "Shop", paths: ["cart.html"] }];
    const w = await world(t, {
      accessRecipe: onMain, headRecipe: atHead ?? undefined, outcomes: [checked("PASS", passed)],
      seed(db, project) { db.updateProject(project, { recipe: recipe + `access: ${JSON.stringify(requested)}\n` }); },
      finishVerdict: (keys, verdict) => runPrepare(NEW, keys, requested, verdict).result,
    });
    await w.server();
    await w.gh.send(w.origin);
    await until(() => w.job(), "queued run");
    await w.worker();
    const job = await until(() => w.job()?.finished && w.job(), "finished run", 110_000);
    const run = w.run();
    assert.equal(run.outcome, expected, job.log);
    assert.equal(w.sb.testers.length, 1, "the PR is tested");
    const file = w.sb.prepares[0].access;
    assert.deepEqual(file.policy.grant, onMain === broken ? [] : ["SHOP_KEY"]);
    assert.deepEqual(Object.keys(file.keys), file.policy.grant);
    if (onMain !== broken) return;
    assert.match(file.policy.instruction, /^gespann could not read the access list in \.gespann\/verify\.yml on main: not valid YAML: .+\. This run gets no project keys\. Correct \.gespann\/verify\.yml on main, or a project manager who read this commit comments \/gespann test \w+ with access on the PR/);
    const { verdict, decision } = JSON.parse(run.verdict);
    // The published verdict.json is the saved document with its decision.
    assert.deepEqual(JSON.parse(readFileSync(join(w.dir, "runs", String(run.id), "verdict.json"))), { ...verdict, decision });
    const reason = "The service ran as a fake. gespann could not read the access list in .gespann/verify.yml on main: not valid YAML";
    const blocked = verdict.checks.filter((c) => c.result === "blocked");
    assert.equal(blocked.length, expected === "BLOCKED" ? 1 : 0, JSON.stringify(verdict));
    if (expected !== "BLOCKED") return;
    assert.ok(blocked[0].observed.startsWith(reason), blocked[0].observed);
    assert.match(blocked[0].observed, /Correct \.gespann\/verify\.yml on main/);
    assert.doesNotMatch(run.verdict, /Rerun|repository unavailable/);
    await until(() => w.gh.comments.some((c) => c.includes(reason)), "published comment");
    assert.ok([...w.gh.checks.values()].some((c) => JSON.stringify(c.output).includes(reason)), "the check names the reason");
  });
}

// A test running when the worker is upgraded (or rolled back) goes on: the next worker re-attaches to the same
// tester and keeps its verdict. A test an older worker started keeps the keys it handed out the old way, also
// for a repair attempt, and the new worker does not ask for the policy again.
for (const [order, outage] of [[["old", "new"], true], [["old", "new"], false], [["new", "old"], true]]) {
  test(`worker ${order.join(" → ")} while the tester runs, policy source ${outage ? "answering 503" : "healthy"}`, { skip: missing, timeout: 150_000 }, async (t) => {
    let down = false;
    const binary = (which) => (which === "old" ? OLD_WORKER : undefined);
    const w = await world(t, { outcomes: ["BLOCKED", "PASS"], hold: [0], accessRecipe: approved, policyDown: () => down && 503 });
    await w.server();
    await w.gh.send(w.origin);
    await until(() => w.job(), "queued run");
    const first = await w.worker({ binary: binary(order[0]) });
    await until(() => w.sb.testers.length === 1, "the first tester to run", 60_000);
    assert.deepEqual(await first.stop("SIGTERM"), [0, null]);
    const tester = w.sb.testers[0];
    const polls = tester.polls;
    const reads = w.gh.policyReads;
    down = outage;
    await w.worker({ binary: binary(order[1]) });
    await until(() => tester.polls > polls, "the next worker to poll the same tester", 30_000);
    tester.released = true;
    const job = await until(() => w.job()?.finished && w.job(), "finished run", 110_000);
    assert.equal(job.status, "done", job.log);
    assert.equal(w.run().outcome, "PASS", job.log);
    assert.equal(w.sb.testers.length, 2, "the same tester, then one after the repair");
    assert.doesNotMatch(job.log, /could not read which keys/);
    if (order[0] === "old") {
      assert.equal(w.gh.policyReads, reads, "the new worker does not decide again");
      assert.match(job.log, /key rules from the pull request still apply in this run: the test was started by an older worker/);
      // The repair attempt gets the keys the way the older worker handed them out.
      assert.deepEqual(w.sb.prepares[1].access, { SHOP_KEY: "GESPANN_FIXTURE_SHOP", OTHER_KEY: "GESPANN_FIXTURE_OTHER" });
    }
  });
}

test("superseding a run interrupts an in-flight policy read", { timeout: 45_000 }, async (t) => {
  const w = await world(t, { outcomes: [], accessRecipe: approved, policyDown: () => new Promise(() => {}) });
  await w.server();
  await w.gh.send(w.origin);
  await w.worker();
  await until(() => w.gh.policyReads === 1, "in-flight policy request");
  w.gh.pr.head.sha = c;
  await w.gh.send(w.origin, "synchronize", { payload: { before: a, after: c } });
  await until(() => w.job(a)?.finished, "superseded run to end", 3000);
  assert.equal(w.job(a).status, "cancelled");
  assert.equal(w.run(a).verdict, null);
  assert.equal(w.sb.boxes.size, 0);
});
});
