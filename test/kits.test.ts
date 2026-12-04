import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { catalog, KITS_FILE } from "../src/verify/kits.ts";
import { plan } from "../src/verify/plan.ts";
import { setupPrompt, testerPrompt } from "../src/verify/prompt.ts";
import { parseRecipe, type RecipeError } from "../src/verify/recipe.ts";
import { finish, prepare, type RunContext } from "../src/verify/run.ts";
import { setupCopyHttp } from "./fixtures/copy-http.ts";

setupCopyHttp();

const recipe = (uses: string, extra = "") => `
version: 1
trigger: { paths: ["**"] }
uses:
${uses}
${extra}
env:
  up: 'echo "up $DATABASE_URL" >> "$GESPANN_WORK/order"'
  down: 'echo down >> "$GESPANN_WORK/order"'
  url: $TEST_COPY_URL
`;

function problems(text: string): string[] {
  try {
    parseRecipe(text);
  } catch (err) {
    return (err as RecipeError).problems;
  }
  return [];
}

test("uses takes names and names with options, and fills in the defaults", () => {
  const r = parseRecipe(recipe(`  - postgres: { version: 15, seed: db/seed.sql, env: PG_URL }\n  - redis\n  - mail\n  - oauth:`));
  assert.deepEqual(
    r.uses.map((u) => [u.kit, u.options, u.provides]),
    [
      ["postgres", { version: "15", seed: "db/seed.sql", env: "PG_URL", database: "app" }, ["PG_URL"]],
      ["redis", { version: "7", env: "REDIS_URL" }, ["REDIS_URL"]],
      ["mail", {}, ["SMTP_HOST", "SMTP_PORT", "SMTP_URL", "MAIL_UI"]],
      ["oauth", { issuer: "default" }, ["OAUTH_ISSUER", "OAUTH_CLIENT_ID", "OAUTH_CLIENT_SECRET"]],
    ],
  );
  const pg = r.uses[0];
  assert.match(pg?.run ?? "", /docker run --rm --name "\$c" '-p' '127\.0\.0\.1::5432'.*'postgres:15-alpine'/);
  assert.match(pg?.ready ?? "", /PG_URL=postgres:\/\/postgres:gespann@127\.0\.0\.1:\$p5432\/app/);
  assert.match(pg?.once ?? "", /psql .* < "db\/seed\.sql"/);
  assert.doesNotMatch(pg?.ready ?? "", /psql/, "the seed is no ready check: a slow one must not run twice");
  assert.match(pg?.stop ?? "", /^c="gespann-\$GESPANN_RUN-postgres"\ndocker rm -f -v "\$c"/);
});

test("blocks start before setup and are removed after everything else", () => {
  const r = parseRecipe(recipe("  - postgres", `setup:\n  - { name: install, run: npm ci }\ncleanup:\n  - { name: logs, run: ./logs.sh }`));
  const p = plan(r).map((x) => `${x.phase} ${x.name}`);
  assert.equal(p[0], "kit postgres (PostgreSQL database): DATABASE_URL");
  assert.equal(p[1], "setup install");
  assert.deepEqual(p.slice(-2), ["stop kit postgres", "cleanup logs"]);
});

test("a recipe without uses has none", () => {
  assert.deepEqual(parseRecipe(recipe("  []").replace("uses:\n  []", "")).uses, []);
});

test("a wrong uses entry names the problem", () => {
  assert.deepEqual(problems(recipe("  - mongo")), ['uses[0].mongo: unknown building block "mongo"; known: postgres, redis, mail, oauth']);
  assert.deepEqual(problems(recipe("  - postgres: { versoin: 16 }")), ["uses[0].postgres.versoin: unknown option of postgres; known: version, database, env, seed"]);
  assert.deepEqual(problems(recipe("  - mail: { port: 25 }")), ["uses[0].mail.port: unknown option of mail, which takes none"]);
  assert.deepEqual(problems(recipe("  - postgres: { env: database_url }")), ["uses[0].postgres.env: an environment variable in upper case, not starting with GESPANN_"]);
  assert.deepEqual(problems(recipe("  - postgres: { seed: ../secrets.sql }")), ["uses[0].postgres.seed: a file relative to the repo, or under $GESPANN_PROJECT"]);
  assert.deepEqual(problems(recipe("  - postgres: { version: latest }")), ["uses[0].postgres.version: a version such as 16"]);
  assert.deepEqual(problems(recipe("  - postgres\n  - postgres")), ["uses[1]: postgres is used twice"]);
  assert.deepEqual(problems(recipe("  - { postgres: {}, redis: {} }")), ["uses[0]: a building block's name, or one name with its options"]);
  assert.deepEqual(problems(recipe("  postgres")), ["uses: must be a list of building blocks"]);
  assert.deepEqual(problems(recipe("  - postgres\n  - redis: { env: DATABASE_URL }")), ["uses: two building blocks set DATABASE_URL"]);
  assert.deepEqual(problems(recipe("  - mail", 'access:\n  - { name: SMTP_URL, about: mail provider, paths: ["mail/**"] }')), ["uses: SMTP_URL is set by a building block and listed in access"]);
});

/** A `docker` on PATH that logs each call and answers the way a running container would. */
function fakeDocker(dir: string): { log: string; seed: string } {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(dir, "docker.log");
  const seed = join(dir, "seed.out");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
echo "$*" >> ${JSON.stringify(log)}
# A container that was never started is not ready: real docker fails port and exec before run.
case "$1" in port|exec) grep -q '^run ' ${JSON.stringify(log)} || exit 1 ;; esac
case "$1" in
  run) exec sleep 60 ;;
  port) echo "127.0.0.1:5555" ;;
  exec) if [ "$2" = "-i" ]; then cat >> ${JSON.stringify(seed)}; else echo PONG; fi ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  return { log, seed };
}

test("a run starts the block before setup, hands its URL on, seeds once and removes the container", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gespann-kits-")));
  writeFileSync(join(dir, "verify.yml"), "");
  writeFileSync(join(dir, "seed.sql"), "insert into users values (1);\n");
  const c: RunContext = { root: dir, recipeFile: join(dir, "verify.yml"), pr: "7", head: "a".repeat(40), base: "b".repeat(40), run: "0123456789ab", work: join(dir, "work"), out: join(dir, "out") };
  const docker = fakeDocker(dir);
  const path = process.env.PATH;
  process.env.PATH = `${join(dir, "bin")}:${path}`;
  try {
    const r = parseRecipe(recipe("  - postgres: { seed: seed.sql }", `setup:\n  - { name: migrate, run: 'echo "setup $DATABASE_URL" >> "$GESPANN_WORK/order"' }`));
    const p = await prepare(c, r);
    assert.ok(p.ok, p.error);
    const order = readFileSync(join(c.work, "order"), "utf8").trim().split("\n");
    assert.deepEqual(order, ["setup postgres://postgres:gespann@127.0.0.1:5555/app", "up postgres://postgres:gespann@127.0.0.1:5555/app"]);
    assert.equal(readFileSync(docker.seed, "utf8"), "insert into users values (1);\n");
    assert.equal(readFileSync(join(c.work, KITS_FILE), "utf8"), "- postgres (PostgreSQL database): PostgreSQL runs at postgres://postgres:gespann@127.0.0.1:5555/app (user postgres, password gespann, database app); the app's data is there.\n");
    await finish(c, r, 0);
    const calls = readFileSync(docker.log, "utf8").trim().split("\n");
    // The ready check polls beside the start, so only the start's own two calls keep their order.
    const start = calls.filter((l) => l.startsWith("rm ") || l.startsWith("run "));
    assert.equal(start[0], "rm -f -v gespann-0123456789ab-postgres");
    assert.match(start[1] ?? "", /^run --rm --name gespann-0123456789ab-postgres -p 127\.0\.0\.1::5432 -e POSTGRES_PASSWORD=gespann -e POSTGRES_DB=app postgres:16-alpine$/);
    assert.equal(calls.filter((l) => l.startsWith("exec -i")).length, 1, "seeded once");
    assert.equal(calls.at(-1), "rm -f -v gespann-0123456789ab-postgres");
  } finally {
    process.env.PATH = path;
  }
});

test("a block that never answers fails the run with its name and is still removed", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gespann-kits-")));
  writeFileSync(join(dir, "verify.yml"), "");
  const c: RunContext = { root: dir, recipeFile: join(dir, "verify.yml"), pr: "7", head: "a".repeat(40), base: "b".repeat(40), run: "0123456789ab", work: join(dir, "work"), out: join(dir, "out") };
  const docker = fakeDocker(dir);
  // `docker run` exits at once: the container did not start.
  writeFileSync(join(dir, "bin", "docker"), readFileSync(join(dir, "bin", "docker"), "utf8").replace("run) exec sleep 60 ;;", 'run) echo "pull access denied" >&2; exit 125 ;;').replace('port) echo "127.0.0.1:5555" ;;', "port) exit 1 ;;"));
  const path = process.env.PATH;
  process.env.PATH = `${join(dir, "bin")}:${path}`;
  try {
    const p = await prepare(c, parseRecipe(recipe("  - redis")));
    assert.equal(p.ok, false);
    assert.match(String(p.error), /^building block "kit redis" stopped before it was ready \(log .*kit-redis\.log\)$/);
    assert.match(readFileSync(join(c.work, "kit-redis.log"), "utf8"), /pull access denied/);
    assert.equal(readFileSync(docker.log, "utf8").trim().split("\n").at(-1), "rm -f -v gespann-0123456789ab-redis");
  } finally {
    process.env.PATH = path;
  }
});

test("a block that dies at once keeps its last words in its log, however slowly its log reader starts", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gespann-kits-")));
  writeFileSync(join(dir, "verify.yml"), "");
  const c: RunContext = { root: dir, recipeFile: join(dir, "verify.yml"), pr: "7", head: "a".repeat(40), base: "b".repeat(40), run: "0123456789ab", work: join(dir, "work"), out: join(dir, "out") };
  fakeDocker(dir);
  writeFileSync(join(dir, "bin", "docker"), readFileSync(join(dir, "bin", "docker"), "utf8").replace("run) exec sleep 60 ;;", 'run) echo "pull access denied" >&2; exit 125 ;;').replace('port) echo "127.0.0.1:5555" ;;', "port) exit 1 ;;"));
  // The log reader is a Node process: on a loaded machine it starts well after the block has died.
  const slow = join(dir, "slow-start.cjs");
  writeFileSync(slow, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);\n");
  const saved = { PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS };
  process.env.PATH = `${join(dir, "bin")}:${saved.PATH}`;
  process.env.NODE_OPTIONS = `--require ${JSON.stringify(slow)}`;
  try {
    const p = await prepare(c, parseRecipe(recipe("  - redis")));
    assert.match(String(p.error), /^building block "kit redis" stopped before it was ready/);
    assert.equal(readFileSync(join(c.work, "kit-redis.log"), "utf8"), "pull access denied\n");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("a container that docker cannot remove, or a Docker that does not answer, is a teardown error; one already gone is not", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gespann-kits-")));
  writeFileSync(join(dir, "verify.yml"), "");
  const c: RunContext = { root: dir, recipeFile: join(dir, "verify.yml"), pr: "7", head: "a".repeat(40), base: "b".repeat(40), run: "0123456789ab", work: join(dir, "work"), out: join(dir, "out") };
  fakeDocker(dir);
  const bin = join(dir, "bin", "docker");
  const path = process.env.PATH;
  process.env.PATH = `${join(dir, "bin")}:${path}`;
  try {
    const r = parseRecipe(recipe("  - redis\n  - postgres"));
    assert.ok((await prepare(c, r)).ok);
    // rm fails for both; Docker says redis is still there and postgres is gone.
    writeFileSync(bin, readFileSync(bin, "utf8").replace("case \"$1\" in", 'case "$1" in\n  rm) exit 1 ;;\n  ps) case "$4" in *redis*) echo abc123 ;; esac; exit 0 ;;'));
    process.env.GESPANN_KIT_STOP_WAIT = "1";
    const t = Date.now();
    const f = await finish(c, r, 0);
    assert.deepEqual(f.teardownErrors, ['building block "redis" was not removed']);
    assert.ok(Date.now() - t < 10_000, "gives up after its wait");
    // Docker down: rm and ps both fail, so neither counts as removed.
    writeFileSync(bin, "#!/bin/sh\nexit 1\n");
    const down = await finish(c, r, 0);
    assert.deepEqual(down.teardownErrors, ['building block "redis" was not removed', 'building block "postgres" was not removed']);
  } finally {
    process.env.PATH = path;
    delete process.env.GESPANN_KIT_STOP_WAIT;
  }
});

test("the setup prompt lists the catalog and the team's choices; the tester learns where the blocks are", () => {
  const s = setupPrompt({ repo: "o/r", repoDir: "/r", projectDir: "/p", criteria: "", kits: { postgres: "use", mail: "own", nope: "use" } });
  for (const k of catalog()) assert.ok(s.includes(`- ${k.name}: ${k.about}`), k.name);
  assert.match(s, /The team chose these blocks on the Setup page; use them: postgres\./);
  assert.match(s, /do not list them in `uses`: mail\./);
  assert.doesNotMatch(s, /nope/);
  const t = testerPrompt({ repo: "o/r", pr: 1, head: "h", base: "b", url: "http://127.0.0.1:3000/", out: "/o", work: "/w", criteria: "", recipe: parseRecipe(recipe("  - mail")) });
  assert.match(t, /\/w\/kits\.md says where each one is and how to use it: mail \(Mail inbox \(Mailpit\) instead of a mail provider\)\./);
});

test("API: the owner chooses blocks for the next setup, the project shows them next to what the recipe uses; others cannot", async () => {
  const { createApp } = await import("../src/server/app.ts");
  const { loadConfig } = await import("../src/server/config.ts");
  const { Db } = await import("../src/server/db.ts");
  const db = new Db(":memory:");
  const server = createApp({ config: loadConfig({ DATA_DIR: "/tmp/gespann-test-data" }), db, github: () => { throw new Error("no github in this test"); }, githubReady: () => false });
  const owner = db.upsertUser({ github_id: 1, login: "tobi", name: "T", avatar: null });
  const mate = db.upsertUser({ github_id: 2, login: "mate", name: "M", avatar: null });
  for (const u of [owner, mate]) db.setRepos(u.id, [{ role: "read", repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  db.createSession("o".repeat(64), owner.id);
  db.createSession("m".repeat(64), mate.id);
  const p = db.createProject({ owner_id: owner.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  db.updateProject(p, { recipe: recipe("  - postgres: { version: 15, env: PG_URL }") });
  const as = (s: string) => ({ Cookie: `gs=${s.repeat(64)}`, "x-gespann": "1" });
  const post = (body: unknown, who = "o") => server.request(`/api/projects/${p}/kits`, { method: "POST", headers: { ...as(who), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  type Detail = { kits: { catalog: { name: string }[]; chosen: Record<string, string>; used: unknown[] } };
  const detail = async () => ((await (await server.request(`/api/projects/${p}`, { headers: as("o") })).json()) as Detail).kits;

  const first = await detail();
  assert.deepEqual(first.catalog.map((k) => k.name), ["postgres", "redis", "mail", "oauth"]);
  assert.deepEqual(first.chosen, {});
  assert.deepEqual(first.used, [{ kit: "postgres", options: { version: "15", env: "PG_URL", database: "app" }, provides: ["PG_URL"] }]);
  assert.equal((await post({ kit: "mail", choice: "use" }, "m")).status, 403);
  assert.equal((await post({ kit: "mongo", choice: "use" })).status, 400);
  assert.equal((await post({ kit: "mail", choice: "always" })).status, 400);
  assert.equal((await post({ kit: "mail", choice: "use" })).status, 200);
  assert.equal((await post({ kit: "postgres", choice: "own" })).status, 200);
  assert.deepEqual((await detail()).chosen, { mail: "use", postgres: "own" });
  assert.equal((await post({ kit: "mail", choice: "auto" })).status, 200);
  assert.deepEqual((await detail()).chosen, { postgres: "own" });
  assert.equal(db.project(p)?.kits, '{"postgres":"own"}', "what the orchestrator hands the setup prompt");
});
