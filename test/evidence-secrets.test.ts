import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { alertJobEnded } from "../src/server/alerts.ts";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { seal } from "../src/server/openrouter.ts";
import { parseRecipe } from "../src/verify/recipe.ts";

// Every stored secret the run evidence filter opens (src/server/evidence.ts), in the shape its writer stores it.
// Put together from parts, so the repository's secret scan does not take a fixture for a real credential.
const fake = (...parts: string[]) => parts.join("-");
const PLAIN = {
  codex: fake("codex", "access", "token", "0f9e8d7c"),
  grok: fake("grok", "session", "key", "1a2b3c4d"),
  claude: fake("sk", "ant", "oat01", "claude", "fixture", "5e6f7a8b"),
  grokKey: fake("xai", "grok", "fixture", "key", "9c0d1e2f"),
  copilot: `gho_${fake("copilotfixturetoken", "3a4b5c6d").replace("-", "")}`,
  openrouter: fake("sk", "or", "v1", "openrouter", "fixture", "7e8f9a0b"),
  access: fake("maps", "access", "fixture", "value", "1c2d3e4f"),
  output: fake("checkout", "token", "fixture", "5a6b7c8d"),
};
const WRONG_KEY = "w".repeat(48);

function setup(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "gespann-evidence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ DATA_DIR: dir, SESSION_SECRET: "s".repeat(48) });
  const db = new Db(":memory:");
  const sealed = (plain: string) => seal(config.sessionSecret, plain);
  const owner = db.upsertUser({ github_id: 1, login: "tobi", name: "T", avatar: null });
  db.setRepos(owner.id, [{ role: "read", repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  db.createSession("o".repeat(64), owner.id);
  const p = db.createProject({ owner_id: owner.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  // Codex and Grok keep their sign-in file (JSON), the others the bare key: orchestrator codex.rs, agent_auth.rs; app.ts.
  db.sql.prepare("update users set codex_state='connected', codex_auth=?, grok_auth=?, claude_key=?, grok_key=?, copilot_key=?, openrouter_key=? where id=?").run(
    sealed(JSON.stringify({ tokens: { access_token: PLAIN.codex } })),
    sealed(JSON.stringify({ "https://accounts.x.ai": { key: PLAIN.grok, email: "a@b.c" } })),
    sealed(PLAIN.claude), sealed(PLAIN.grokKey), sealed(PLAIN.copilot), sealed(PLAIN.openrouter), owner.id);
  db.setAccessKey(p, "MAPS_API_KEY", sealed(PLAIN.access), "…3e4f");
  const at = new Date().toISOString();
  const all = Object.values(PLAIN).join(" ");
  const projectSecrets = Object.entries(PLAIN).filter(([k]) => k !== "output").map(([, v]) => v).join(" ");
  db.sql.prepare("update projects set setup_error=? where id=?").run(`setup failed with ${projectSecrets}`, p);
  const run = Number(db.sql.prepare("insert into runs (project_id, pr, title, head, base, base_ref, status, outcome, verdict, token, files, created, started, finished, error) values (?, 7, ?, ?, ?, 'main', 'done', 'PASS', ?, ?, '[]', ?, ?, ?, ?)").run(
    p, `uses ${all}`, "b".repeat(40), "a".repeat(40),
    JSON.stringify({ outcome: "PASS", problems: [], verdict: { verdict: "PASS", summary: `saw ${all}`, checks: [], proof: [] } }), "0".repeat(32), at, at, at, all,
  ).lastInsertRowid);
  // The orchestrator's journal (orchestrator/src/journal.rs): the run's credentials, sealed as one JSON list.
  db.sql.exec("create table if not exists job_steps (job_id integer not null, key text not null, result text not null, primary key (job_id, key))");
  const job = Number(db.sql.prepare("insert into jobs (project_id, kind, status, run_id, error, created) values (?, 'run', 'done', ?, ?, ?)").run(p, run, `job saw ${all}`, at).lastInsertRowid);
  db.sql.prepare("insert into jobs (project_id, kind, status, log, error, created) values (?, 'setup', 'failed', ?, ?, ?)").run(p, `setup log ${projectSecrets}`, `setup err ${projectSecrets}`, at);
  db.sql.prepare("insert into job_steps (job_id, key, result) values (?, 'output.credentials', ?)").run(job, sealed(JSON.stringify([PLAIN.output])));
  const server = createApp({ config, db, github: () => { throw new Error("no github in this test"); }, githubReady: () => false });
  const pages = async () => {
    const answers: { path: string; status: number; body: string }[] = [];
    for (const path of ["/api/projects", `/api/projects/${p}`, `/api/projects/${p}/runs`, `/api/runs/${run}`]) {
      const res = await server.request(path, { headers: { Cookie: `gs=${"o".repeat(64)}`, "x-gespann": "1" } });
      answers.push({ path, status: res.status, body: await res.text() });
    }
    return answers;
  };
  return { db, config, server, p, run, job, pages, owner };
}

test("the project list, a project, its runs and a run load with every kind of stored secret, and none of them shows", async (t) => {
  const { p, pages } = setup(t);
  const answers = await pages();
  for (const { path, status, body } of answers) {
    assert.equal(status, 200, path);
    for (const [kind, plain] of Object.entries(PLAIN)) assert.equal(body.includes(plain), false, `${path} shows the ${kind} secret`);
  }
  const project = JSON.parse(answers.find((a) => a.path === `/api/projects/${p}`)!.body) as {
    setup_error: string;
    jobs: { kind: string; status: string; error: string | null; log: string }[];
  };
  assert.match(project.setup_error, /\[redacted run credential/);
  assert.deepEqual(project.jobs.map((j) => `${j.kind}:${j.status}`).sort(), ["run:done", "setup:failed"]);
  assert.match(project.jobs.find((j) => j.kind === "run")!.error ?? "", /\[redacted run credential/);
  assert.match(project.jobs.find((j) => j.kind === "setup")!.log, /\[redacted run credential/);
});

test("get_run filters object keys in older stored verdicts before flattening them", async (t) => {
  const { db, server, run, owner } = setup(t);
  const image = PLAIN.access + ".png";
  const before = PLAIN.output + ".png";
  const check = { expect: "saved", observed: "visible", result: "pass", [PLAIN.access]: "extra", "meta.data": { [PLAIN.output]: 1 },
    proof: [image], before: { observed: "missing", proof: [before] } };
  db.updateRun(run, { files: JSON.stringify([image, before]), verdict: JSON.stringify({ outcome: "PASS", problems: [], verdict: { verdict: "PASS", summary: "saved", checks: [check], proof: [image] } }) });
  const { token } = db.createToken(owner.id, "mcp-check");
  const res = await server.request("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_run", arguments: { run_id: run } } }),
  });
  assert.equal(res.status, 200);
  const body = await res.text();
  const data = JSON.parse(body).result.structuredContent;
  assert.equal(data.show_user.screenshots.length, 1);
  assert.equal(data.show_user.screenshots[0].observed, "visible");
  assert.equal(data.show_user.screenshots[0].url, data.files[0].url);
  assert.equal(data.show_user.screenshots[0].before.url, data.files[1].url);
  assert.equal(body.includes(PLAIN.access), false);
  assert.equal(body.includes(PLAIN.output), false);
});

test("the project list sends of the newest run only the fields it shows", async (t) => {
  const { db, run, pages } = setup(t);
  db.updateRun(run, { conflict: JSON.stringify(["src/checkout.ts"]) });
  const list = (await pages()).find((a) => a.path === "/api/projects")!;
  const { last } = (JSON.parse(list.body) as { projects: { last: Record<string, unknown> }[] }).projects[0]!;
  assert.deepEqual(Object.keys(last), ["id", "pr", "branch", "status", "outcome", "conflict", "created", "started"]);
  assert.equal(last.conflict, "[]", "that there is a conflict, not in which files");
});

// A value no writer stores, one sealed with another key, and a sealed sign-in that is not the JSON its writer stores.
const UNREADABLE: { kind: keyof typeof PLAIN; what: RegExp; spoil: (s: ReturnType<typeof setup>) => void }[] = [
  ...(["codex_auth", "grok_auth", "claude_key", "grok_key", "copilot_key", "openrouter_key"] as const).flatMap((column) => {
    const kind = ({ codex_auth: "codex", grok_auth: "grok", claude_key: "claude", grok_key: "grokKey", copilot_key: "copilot", openrouter_key: "openrouter" } as const)[column];
    const what = new RegExp(`${column} of user`);
    return [
      { kind, what, spoil: (s: ReturnType<typeof setup>) => s.db.sql.prepare(`update users set ${column}='sealed-fixture-value' where id=?`).run(s.owner.id) },
      { kind, what, spoil: (s: ReturnType<typeof setup>) => s.db.sql.prepare(`update users set ${column}=? where id=?`).run(seal(WRONG_KEY, "x".repeat(20)), s.owner.id) },
    ];
  }),
  { kind: "codex", what: /codex_auth of user/, spoil: (s) => s.db.sql.prepare("update users set codex_auth=? where id=?").run(seal("s".repeat(48), "not json"), s.owner.id) },
  { kind: "access", what: /project access MAPS_API_KEY of project/, spoil: (s) => s.db.sql.prepare("update project_access set sealed='sealed-fixture-value'").run() },
  { kind: "access", what: /project access MAPS_API_KEY of project/, spoil: (s) => s.db.sql.prepare("update project_access set sealed=?").run(seal(WRONG_KEY, PLAIN.access)) },
  { kind: "output", what: /output\.credentials/, spoil: (s) => s.db.sql.prepare("update job_steps set result='sealed-fixture-value'").run() },
  { kind: "output", what: /output\.credentials/, spoil: (s) => s.db.sql.prepare("update job_steps set result=?").run(seal("s".repeat(48), "{not a list")) },
];

test("one unreadable stored secret leaves the pages up, the other secrets hidden, and names itself in the server log", async (t) => {
  const named = new Set<string>();
  for (const [index, { kind, what, spoil }] of UNREADABLE.entries()) {
    const s = setup(t);
    spoil(s);
    const logged: string[] = [];
    const error = t.mock.method(console, "error", (line: unknown) => { logged.push(String(line)); });
    try {
      for (const { path, status, body } of await s.pages()) {
        assert.equal(status, 200, `case ${index} (${kind}): ${path} answered ${status}: ${body.slice(0, 200)}`);
        for (const [other, plain] of Object.entries(PLAIN)) {
          if (other !== kind) assert.equal(body.includes(plain), false, `case ${index} (${kind}): ${path} shows the ${other} secret`);
        }
      }
    } finally {
      error.mock.restore();
    }
    // Logged once per stored value and server process: only the first case of each value is guaranteed a line.
    for (const line of logged) {
      const entry = JSON.parse(line) as { level: string; at: string; stored: string; message: string };
      assert.equal(entry.at, "evidence filter");
      assert.match(entry.stored, what);
      named.add(what.source);
      assert.match(entry.message, /could not be opened/);
      for (const plain of Object.values(PLAIN)) assert.equal(line.includes(plain), false, "the log never holds a secret");
    }
  }
  assert.equal(named.size, new Set(UNREADABLE.map((c) => c.what.source)).size, "every kind of stored value is named in the log");
});

test("setup_error, MCP setup_status, and setup alert mails redact journaled and stored setup secrets", async (t) => {
  const { db, config, server, p, run, owner } = setup(t);
  const setupJournalSecret = fake("setup", "checkout", "journal", "9d8c7b6a");
  // Exactly 12 chars fit before both the 4000-char notes cap (3988 + 12) and the 600-char alert cap (588 + 12).
  const splitPrefix = setupJournalSecret.slice(0, 12);
  const splitSuffix = setupJournalSecret.slice(12);
  const at = new Date().toISOString();
  // Exactly 61 lines total so slice(-60) cuts right between splitPrefix (line 1) and splitSuffix (line 2).
  const wrappedLog = `${splitPrefix}\n${splitSuffix}\n${Array.from({ length: 58 }, (_, i) => `line ${i}`).join("\n")}\nsetup log leaked ${PLAIN.access} and ${setupJournalSecret}`;
  assert.equal(wrappedLog.split("\n").length, 61);
  const straddlingErr = `${"e".repeat(588)}${setupJournalSecret} after`;
  const straddlingNotes = `${"n".repeat(3988)}${setupJournalSecret} after`;
  const approvedRecipe = [
    "version: 1",
    `trigger: { branches: ["main", "approved-${PLAIN.access}"], paths: ["src/**"] }`,
    "uses: [mail]",
    "access:",
    "  - name: MAPS_API_KEY",
    `    about: "Maps approved (${PLAIN.access} / ${setupJournalSecret})"`,
    '    paths: ["src/**"]',
    "env:",
    `  up: "echo ${PLAIN.access}"`,
    '  down: "true"',
    "  url: http://127.0.0.1:3000",
    "",
  ].join("\n");
  const proposedRecipe = [
    "version: 1",
    `trigger: { branches: ["main", "proposed-${PLAIN.access}-${PLAIN.output}"], paths: ["src/**"] }`,
    "uses: [mail]",
    "access:",
    "  - name: MAPS_API_KEY",
    `    about: "Maps proposed (${PLAIN.access} / ${setupJournalSecret} / ${PLAIN.output})"`,
    '    paths: ["src/**", "lib/**"]',
    "  - name: OTHER_API_KEY",
    `    about: "Other service (${PLAIN.access} / ${setupJournalSecret})"`,
    '    paths: ["src/**"]',
    "env:",
    `  up: "echo ${PLAIN.access} ${PLAIN.output}"`,
    '  down: "true"',
    "  url: http://127.0.0.1:3000",
    "",
  ].join("\n");
  parseRecipe(approvedRecipe);
  parseRecipe(proposedRecipe);
  const setupJob = Number(
    db.sql.prepare("insert into jobs (project_id, kind, status, log, error, created) values (?, 'setup', 'failed', ?, ?, ?)").run(
      p,
      wrappedLog,
      straddlingErr,
      at,
    ).lastInsertRowid,
  );
  db.sql.prepare("insert into job_steps (job_id, key, result) values (?, 'output.checkout.1', ?)").run(
    setupJob,
    seal(config.sessionSecret, JSON.stringify([setupJournalSecret])),
  );
  db.sql.prepare("insert into run_publications (run_id, tries, due, error) values (?, 12, '9999', ?)").run(
    run,
    `publish failed with ${PLAIN.access} and ${PLAIN.output}`,
  );
  db.sql.prepare("update projects set setup='failed', setup_error=?, notes=?, recipe=?, access_recipe=?, branches=? where id=?").run(
    `setup failed with ${PLAIN.access} and ${setupJournalSecret}`,
    straddlingNotes,
    proposedRecipe,
    approvedRecipe,
    `main,cfg-${PLAIN.access}`,
    p,
  );

  // GET /api/projects/:id (including for a separate user with read access) must redact recipe, access_recipe, branches, access_policy, kits, publicationError, setup_error, notes, and jobs.
  const reader = db.upsertUser({ github_id: 2, login: "reader", name: "R", avatar: null });
  db.setRepos(reader.id, [{ role: "read", repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  db.createSession("r".repeat(64), reader.id);
  for (const [who, cookie] of [["owner", "o".repeat(64)], ["reader", "r".repeat(64)]] as const) {
    const pageRes = await server.request(`/api/projects/${p}`, { headers: { Cookie: `gs=${cookie}`, "x-gespann": "1" } });
    assert.equal(pageRes.status, 200);
    const pageBody = await pageRes.text();
    const parsed = JSON.parse(pageBody) as {
      branches: string[];
      recipe_branches: string[];
      access_policy: { entries: unknown[] | null; proposed: { entries: unknown[] } | null };
      kits: { used: unknown[] };
      runs: { publicationError: string | null }[];
    };
    assert.ok(parsed.branches.length > 0 && parsed.recipe_branches.length > 0, "branch lists populated");
    assert.ok((parsed.access_policy.entries?.length ?? 0) > 0 && (parsed.access_policy.proposed?.entries.length ?? 0) > 0, "policy entries & proposed populated");
    assert.ok(parsed.kits.used.length > 0, "kits.used populated");
    assert.match(parsed.runs[0]?.publicationError ?? "", /\[redacted run credential/);
    assert.equal(pageBody.includes(setupJournalSecret), false, `GET /api/projects/:id (${who}) leaked journaled setup secret`);
    assert.equal(pageBody.includes(PLAIN.output), false, `GET /api/projects/:id (${who}) leaked run journal secret`);
    assert.equal(pageBody.includes(PLAIN.access), false, `GET /api/projects/:id (${who}) leaked stored secret`);
    assert.match(pageBody, /\[redacted run credential/, `GET /api/projects/:id (${who}) missing redaction marker`);
  }

  // MCP setup_status (both overview and per-project detail) must redact BEFORE slicing notes (4000) and log_tail (60 lines).
  const { token } = db.createToken(owner.id, "mcp-check");
  const mcpCall = async (args: Record<string, unknown>) => {
    const res = await server.request("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "setup_status", arguments: args } }),
    });
    assert.equal(res.status, 200);
    return res.text();
  };
  for (const [label, args] of [["overview", {}], ["projectSetup", { repo: "acme/shop" }]] as const) {
    const body = await mcpCall(args);
    if (label === "projectSetup") assert.match(body, /OTHER_API_KEY/, "missing service is listed");
    assert.equal(body.includes(setupJournalSecret), false, `MCP setup_status (${label}) leaked journaled setup secret`);
    assert.equal(body.includes(splitPrefix), false, `MCP setup_status (${label}) leaked truncated prefix of journaled setup secret`);
    assert.equal(body.includes(splitSuffix), false, `MCP setup_status (${label}) leaked truncated suffix of journaled setup secret`);
    assert.equal(body.includes(PLAIN.access), false, `MCP setup_status (${label}) leaked stored secret`);
    assert.match(body, /\[redacted run credential/, `MCP setup_status (${label}) missing redaction marker`);
  }

  // Setup failure alert mail must redact BEFORE truncating reason at 600 chars.
  db.sql.prepare("update users set email='owner@example.test' where id=?").run(owner.id);
  const sent: { text: string }[] = [];
  await alertJobEnded({ db, config, mailer: { sends: true, send: async (m) => { sent.push(m); } } }, setupJob);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.text.includes(setupJournalSecret), false, "alert mail leaked journaled setup secret");
  assert.equal(sent[0]!.text.includes(splitPrefix), false, "alert mail leaked truncated prefix across 600-char boundary");
  assert.match(sent[0]!.text, /\[redacted /);
});
