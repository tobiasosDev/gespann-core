import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { ModuleJob } from "../src/server/extension.ts";
import { Github } from "../src/server/github.ts";
import { refusal } from "../src/server/jobs.ts";

const repo = (id: number, full_name: string, priv: boolean) => ({ repo_id: id, installation_id: 9, account: full_name.split("/")[0]!, full_name, private: priv, default_branch: "main" });

test("server module: admit reads the repository's visibility from GitHub as the job asks; private when GitHub fails", async () => {
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  // Stored as public (a stale sign-in): GitHub's answer wins.
  const lib = db.createProject({ owner_id: u.id, installation_id: 9, repo: "tobi/lib", repo_id: 11, default_branch: "main", private: false });
  const seen: ModuleJob[] = [];
  const module = { name: "test", admit: (j: ModuleJob) => (seen.push(j), null) };
  const live = new Map<number, boolean | Error>([[11, true]]);
  const asked: string[] = [];
  const gh = {
    repoPrivate: async (installation: number, repoId: number) => {
      asked.push(`${installation}:${repoId}`);
      const v = live.get(repoId);
      if (v instanceof Error || v === undefined) throw v ?? new Error("GitHub 404");
      return v;
    },
  };
  const github = () => gh as unknown as Github;
  const admit = async (deps: Parameters<typeof refusal>[0]) => refusal(deps, { id: db.enqueue(lib, "run"), kind: "run" }, db.project(lib)!);

  await admit({ db, module, github });
  assert.deepEqual([seen.at(-1)?.repo, seen.at(-1)?.private], ["tobi/lib", true], "went private: no stale public flag");
  assert.equal(db.project(lib)?.private, 1, "the answer refreshes the stored value");
  assert.deepEqual(asked, ["9:11"], "one call per job, by repository id");

  live.set(11, false);
  await admit({ db, module, github });
  assert.equal(seen.at(-1)?.private, false);
  assert.equal(db.project(lib)?.private, 0);

  live.set(11, new Error("GitHub 502"));
  await admit({ db, module, github });
  assert.equal(seen.at(-1)?.private, true, "GitHub failed: private");
  assert.equal(db.project(lib)?.private, 0, "a failed call leaves the stored value");
  await admit({ db, module, github: () => { throw new Error("no app"); } });
  await admit({ db, module });
  assert.deepEqual(seen.slice(-2).map((j) => j.private), [true, true], "no GitHub app: private");
});

test("a project takes its visibility from the repository list and keeps it fresh from sign-ins and webhooks", async () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-visibility-")) });
  const db = new Db(":memory:");
  db.setSetting("github_app", JSON.stringify({ appId: "1", slug: "gespann-test", privateKey: "x", webhookSecret: "whs", clientId: "c", clientSecret: "s" }));
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  db.createSession("s".repeat(64), u.id);
  db.setRepos(u.id, [{ ...repo(11, "tobi/lib", false), role: "manage" }]);
  const server = createApp({ config, db, github: () => { throw new Error("no github"); }, githubReady: () => true });
  const res = await server.request("/api/projects", { method: "POST", body: JSON.stringify({ installation: 9, repo: 11 }), headers: { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1", "content-type": "application/json" } });
  assert.equal(res.status, 200);
  const id = ((await res.json()) as { id: number }).id;
  assert.equal(db.project(id)?.private, 0, "created from the repository list: public");

  // The repository went private: the next sign-in's list says so.
  db.setRepos(u.id, [{ ...repo(11, "tobi/lib", true), role: "read" }]);
  assert.equal(db.project(id)?.private, 1);

  // Every webhook that carries the repository updates it, whatever the event.
  const send = async (event: string, payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload);
    const sig = `sha256=${createHmac("sha256", "whs").update(body).digest("hex")}`;
    assert.equal((await server.request("/github/webhook", { method: "POST", body, headers: { "x-github-event": event, "x-hub-signature-256": sig } })).status, 202);
  };
  await send("repository", { action: "publicized", repository: { id: 11, full_name: "tobi/lib", private: false } });
  assert.equal(db.project(id)?.private, 0);
  assert.equal(db.repos(u.id)[0]?.private, 0, "the repository list follows too");
  await send("issue_comment", { action: "edited", repository: { id: 11, private: true } });
  assert.equal(db.project(id)?.private, 1);
  await send("issue_comment", { action: "edited", repository: { id: 11 } });
  assert.equal(db.project(id)?.private, 1, "an event without the flag changes nothing");
});

test("projects from before the column start private, also when an old repository list says public", () => {
  const file = join(mkdtempSync(join(tmpdir(), "gespann-visibility-")), "db.sqlite");
  new Db(file);
  const raw = new DatabaseSync(file);
  raw.exec("alter table projects drop column private");
  raw.exec("insert into users (id, github_id, login, created) values (1, 1, 'tobi', '2026-01-01')");
  raw.exec("alter table user_repos drop column role");
  raw.exec("insert into user_repos values (1, 11, 9, 'tobi', 'tobi/lib', 0, 'main'), (1, 12, 9, 'tobi', 'tobi/app', 1, 'main')");
  for (const [id, name] of [
    [11, "tobi/lib"],
    [12, "tobi/app"],
    [13, "tobi/gone"],
  ] as const)
    raw.prepare("insert into projects (owner_id, installation_id, repo, repo_id, default_branch, created) values (1, 9, ?, ?, 'main', '2026-01-01')").run(name, id);
  raw.close();
  const db = new Db(file);
  assert.deepEqual(
    db.allProjects().map((p) => [p.repo, p.private]),
    [
      ["tobi/lib", 1],
      ["tobi/app", 1],
      ["tobi/gone", 1],
    ],
  );
});

test("GitHub: a repository's visibility is read by its id with the installation token", async () => {
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const paths: string[] = [];
  const answers: Record<string, unknown> = { "/repositories/11": { id: 11, private: false }, "/repositories/12": { id: 12, private: true }, "/repositories/13": { id: 13 } };
  const fetchImpl = (async (url: string) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path.endsWith("/access_tokens")) return new Response(JSON.stringify({ token: "t", expires_at: new Date(Date.now() + 3600_000).toISOString() }));
    return path in answers ? new Response(JSON.stringify(answers[path])) : new Response("Not Found", { status: 404 });
  }) as unknown as typeof fetch;
  const gh = new Github({ appId: "1", slug: "s", privateKey: key, webhookSecret: "w", clientId: "c", clientSecret: "s" }, fetchImpl);
  assert.equal(await gh.repoPrivate(9, 11), false);
  assert.equal(await gh.repoPrivate(9, 12), true);
  await assert.rejects(gh.repoPrivate(9, 13), /no visibility/);
  await assert.rejects(gh.repoPrivate(9, 14), /404/);
  assert.deepEqual(paths.slice(0, 2), ["/app/installations/9/access_tokens", "/repositories/11"]);
});

test("the visibility lookup has one deadline for the token and the lookup; past it the job counts as private", async () => {
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  const lib = db.createProject({ owner_id: u.id, installation_id: 9, repo: "tobi/lib", repo_id: 11, default_branch: "main", private: false });
  const seen: ModuleJob[] = [];
  const module = { name: "test", admit: (j: ModuleJob) => (seen.push(j), null) };
  let signal: AbortSignal | undefined;
  // A GitHub that never answers and ignores the signal: the deadline still ends the wait.
  const hang = { repoPrivate: (_i: number, _r: number, s?: AbortSignal) => ((signal = s), new Promise<boolean>(() => undefined)) };
  const started = Date.now();
  await refusal({ db, module, github: () => hang as unknown as Github, visibilityMs: 50 }, { id: db.enqueue(lib, "run"), kind: "run" }, db.project(lib)!);
  assert.equal(seen.at(-1)?.private, true);
  assert.ok(Date.now() - started < 1000, "answered at the deadline");
  assert.equal(signal?.aborted, true, "the lookup is told to stop");

  // The caller can cancel both the token request and the lookup, including their own deadlines.
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const signals: (AbortSignal | undefined)[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    signals.push(init.signal ?? undefined);
    if (new URL(url).pathname.endsWith("/access_tokens")) return new Response(JSON.stringify({ token: "t", expires_at: new Date(Date.now() + 3600_000).toISOString() }));
    return new Response(JSON.stringify({ private: false }));
  }) as unknown as typeof fetch;
  const gh = new Github({ appId: "1", slug: "s", privateKey: key, webhookSecret: "w", clientId: "c", clientSecret: "s" }, fetchImpl);
  const ac = new AbortController();
  assert.equal(await gh.repoPrivate(9, 11, ac.signal), false);
  assert.equal(signals.length, 2);
  assert.ok(signals.every((s) => s?.aborted === false));
  ac.abort();
  assert.ok(signals.every((s) => s?.reason === ac.signal.reason));
});
