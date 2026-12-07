import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { installationEvent } from "../src/server/installations.ts";
import { Db } from "../src/server/db.ts";
import type { ServerModule, SignInMethod } from "../src/server/extension.ts";
import { type Github, Github as GithubImpl, GithubError, githubUnavailable, type UserToken } from "../src/server/github.ts";

const config = loadConfig({ DATA_DIR: "/tmp/gespann-test-data", BASE_URL: "http://gespann.test", SESSION_SECRET: "sign-in-test-secret".repeat(2) });

/** A provider that signs in whoever `next` names. */
function provider(): SignInMethod & { next: { subject: string; email: string } | Error } {
  const m = {
    id: "sso",
    label: "Continue with Google or SSO",
    next: { subject: "user_1", email: "tobi@acme.test" } as { subject: string; email: string } | Error,
    authorizeUrl: ({ redirectUri, state }: { redirectUri: string; state: string }) => `https://idp.test/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`,
    identify: async ({ query }: { query: Record<string, string> }) => {
      assert.equal(query.code, "idp-code");
      if (m.next instanceof Error) throw m.next;
      return m.next;
    },
  };
  return m;
}

/** GitHub with one user and one repository; user tokens expire and come with a refresh token. */
function github() {
  const calls: string[] = [];
  let n = 0;
  const gh = {
    who: { id: 7, login: "tobi", name: "Tobi" as string | null, avatar_url: "" },
    /** "refused": GitHub turns the refresh token down; "down": GitHub cannot be reached. */
    refreshFails: null as "refused" | "down" | null,
    /** Holds every refresh until it settles. */
    pause: Promise.resolve() as Promise<unknown>,
    exchangeCode: async (): Promise<UserToken> => ({ access: `access-${++n}`, refresh: `refresh-${n}` }),
    refreshUserToken: async (r: string): Promise<UserToken> => {
      calls.push(`refresh ${r}`);
      await new Promise((r) => setTimeout(r, 5));
      await gh.pause;
      if (gh.refreshFails === "refused") throw new GithubError(400, "bad_refresh_token");
      if (gh.refreshFails === "down") throw new TypeError("fetch failed");
      return { access: `access-${++n}`, refresh: `refresh-${n}` };
    },
    user: async () => gh.who,
    /** No verified GitHub address, so a sign-in's address can fill it. */
    verifiedEmail: async () => null,
    userInstallations: async (t: string) => {
      calls.push(`installations ${t}`);
      return [{ id: 9, account: "acme" }];
    },
    userRepos: async () => [{ id: 1, full_name: "acme/shop", default_branch: "main", private: true, permissions: { admin: true, push: true } }],
    installUrl: () => "https://github.com/apps/x/installations/new",
    authorizeUrl: (_r: string, state: string) => `https://github.com/login/oauth/authorize?state=${state}`,
  };
  return { gh, calls };
}

/** Cookies a response sets, as name → value (empty for a deleted cookie). */
function cookies(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of res.headers.getSetCookie()) {
    const [pair = ""] = line.split(";");
    const i = pair.indexOf("=");
    out[pair.slice(0, i)] = pair.slice(i + 1);
  }
  return out;
}

function setup() {
  const db = new Db(":memory:");
  const sso = provider();
  const { gh, calls } = github();
  const module: ServerModule = { name: "sso", signIn: [sso] };
  const server = createApp({ config, db, github: () => gh as unknown as Github, githubReady: () => true, module });
  /** The provider's round trip: start, then come back with the code. */
  const viaProvider = async () => {
    const start = await server.request("/auth/with/sso");
    const to = new URL(start.headers.get("location") ?? "");
    assert.equal(to.searchParams.get("redirect_uri"), "http://gespann.test/auth/with/sso/callback");
    const state = to.searchParams.get("state");
    return server.request(`/auth/with/sso/callback?code=idp-code&state=${state}`, { headers: { Cookie: `gs_signin=${cookies(start).gs_signin}` } });
  };
  /** GitHub's round trip; `link`: started from "Connect GitHub" (`/auth/github?link=1`), else a plain sign-in. */
  const viaGithub = async (extra = "", link = true, back = extra) => {
    const start = await server.request(`/auth/github${link ? "?link=1" : ""}`, { headers: { Cookie: extra.replace(/^; /, "") } });
    const oauth = cookies(start).gs_oauth ?? "";
    return server.request(`/auth/github/callback?state=${oauth.split(".")[0]}&code=c`, { headers: { Cookie: `gs_oauth=${oauth}${back}` } });
  };
  return { db, sso, gh, calls, server, viaProvider, viaGithub };
}

test("a module's sign-in methods show on the sign-in page; a bad id stops the server", async () => {
  const { server } = setup();
  assert.deepEqual((await (await server.request("/api/me")).json()).signIn, [{ id: "sso", label: "Continue with Google or SSO" }]);
  const plain = createApp({ config, db: new Db(":memory:"), github: () => github().gh as unknown as Github, githubReady: () => true });
  assert.deepEqual((await (await plain.request("/api/me")).json()).signIn, []);
  const bad = { ...provider(), id: "Bad Id" };
  assert.throws(() => createApp({ config, db: new Db(":memory:"), github: () => { throw new Error("no github"); }, githubReady: () => true, module: { name: "x", signIn: [bad] } }), /sign-in method id "Bad Id"/);
});

test("first sign-in links GitHub once; the next one goes straight in and re-reads the repositories", async () => {
  const { db, calls, viaProvider, viaGithub } = setup();

  const first = await viaProvider();
  assert.equal(first.headers.get("location"), "/?link=sso", "unknown sign-in: connect GitHub first");
  assert.equal(cookies(first).gs, undefined, "no session before GitHub is linked");
  const link = cookies(first).gs_link;
  assert.ok(link);

  const gh = await viaGithub(`; gs_link=${link}`);
  assert.equal(gh.headers.get("location"), "/projects/new");
  assert.match(cookies(gh).gs ?? "", /^[0-9a-f]{64}$/);
  const user = db.identityUser("sso", "user_1");
  assert.equal(user?.login, "tobi", "the sign-in is linked to the GitHub user");
  const kept = db.githubToken(user.id) ?? "";
  assert.ok(kept && !kept.includes("refresh-1"), "the GitHub token is kept, sealed");

  // Two weeks later: the repository list is stale, the provider alone signs in.
  db.sql.prepare("update users set repos_synced = '2000-01-01T00:00:00Z'").run();
  calls.length = 0;
  const again = await viaProvider();
  assert.equal(again.headers.get("location"), "/projects/new");
  assert.match(cookies(again).gs ?? "", /^[0-9a-f]{64}$/);
  assert.deepEqual(calls, ["refresh refresh-1", "installations access-2"], "GitHub token refreshed, repositories read again");
  assert.ok(Date.parse(db.user(user.id)?.repos_synced ?? "") > Date.now() - 60_000);
  assert.equal(db.user(user.id)?.email, "tobi@acme.test", "the sign-in's address fills the empty one for mail");
});

test("a GitHub token that stopped working sends the user to link GitHub again", async () => {
  const { db, gh, viaProvider, viaGithub } = setup();
  const first = await viaProvider();
  await viaGithub(`; gs_link=${cookies(first).gs_link}`);
  const user = db.identityUser("sso", "user_1")!;

  gh.refreshFails = "refused";
  const again = await viaProvider();
  assert.equal(again.headers.get("location"), "/?link=sso&account=tobi");
  assert.equal(cookies(again).gs, undefined);
  assert.equal(db.githubToken(user.id), null, "the dead token is dropped");

  // Reconnecting another account must keep the original identity.
  gh.refreshFails = null;
  gh.who = { id: 8, login: "tobi-work", name: null, avatar_url: "" };
  const wrong = await viaGithub(`; gs_link=${cookies(again).gs_link}`);
  assert.equal(db.identityUser("sso", "user_1")?.github_id, 7);
  assert.equal(cookies(wrong).gs, undefined);
  assert.match(wrong.headers.get("location") ?? "", /account=tobi/);
  gh.who = { id: 7, login: "renamed", name: null, avatar_url: "" };
  const right = await viaGithub(`; gs_link=${cookies(again).gs_link}`);
  assert.ok(cookies(right).gs);
  assert.equal(db.identityUser("sso", "user_1")?.login, "renamed");
});

test("GitHub out of reach keeps the token; two sign-ins at once refresh it once", async () => {
  const { db, gh, calls, viaProvider, viaGithub } = setup();
  await viaGithub(`; gs_link=${cookies(await viaProvider()).gs_link}`);
  const user = db.identityUser("sso", "user_1")!;
  const kept = db.githubToken(user.id);

  gh.refreshFails = "down";
  const down = await viaProvider();
  assert.equal(down.headers.get("location"), "/?signin=github-unavailable");
  assert.equal(db.githubToken(user.id), kept, "the token stays for the next try");

  gh.refreshFails = null;
  calls.length = 0;
  const both = await Promise.all([viaProvider(), viaProvider()]);
  assert.deepEqual(both.map((r) => r.headers.get("location")), ["/projects/new", "/projects/new"]);
  assert.equal(calls.filter((c) => c.startsWith("refresh")).length, 1, "GitHub takes each refresh token once");
});

test("a plain GitHub sign-in never links a pending sign-in", async () => {
  const { db, viaProvider, viaGithub } = setup();
  const pending = cookies(await viaProvider()).gs_link;
  // The "Connect GitHub" page was left open; the person signs in with GitHub in another tab.
  const plain = await viaGithub(`; gs_link=${pending}`, false);
  assert.match(cookies(plain).gs ?? "", /^[0-9a-f]{64}$/);
  assert.equal(db.identityUser("sso", "user_1"), undefined);
});

test("Connect GitHub links only the sign-in it was started for", async () => {
  const { db, sso, viaProvider, viaGithub } = setup();
  const first = cookies(await viaProvider()).gs_link;
  sso.next = { subject: "user_2", email: "eve@acme.test" };
  const second = cookies(await viaProvider()).gs_link;
  // "Connect GitHub" for the first; by the time GitHub returns, the browser holds the second.
  await viaGithub(`; gs_link=${first}`, true, `; gs_link=${second}`);
  assert.equal(db.identityUser("sso", "user_1"), undefined);
  assert.equal(db.identityUser("sso", "user_2"), undefined);
});

test("a refusal that arrives after a newer GitHub sign-in keeps the newer token", async () => {
  const { db, gh, viaProvider, viaGithub } = setup();
  await viaGithub(`; gs_link=${cookies(await viaProvider()).gs_link}`);
  const user = db.identityUser("sso", "user_1")!;
  gh.refreshFails = "refused";
  let release = () => {};
  gh.pause = new Promise<void>((r) => (release = r));
  const late = viaProvider();
  await new Promise((r) => setTimeout(r, 20));
  await viaGithub("", false);
  const newer = db.githubToken(user.id);
  release();
  assert.equal((await late).headers.get("location"), "/?signin=github-unavailable", "a retry uses the newer token");
  assert.equal(db.githubToken(user.id), newer, "the token from the GitHub sign-in stays");
});

test("GitHub's token endpoint: a refused token is a 400, an outage keeps its status", async () => {
  let reply = () => new Response(JSON.stringify({ error: "bad_refresh_token", error_description: "The refresh token passed is incorrect or expired." }));
  const app = { appId: "1", slug: "x", privateKey: "k", webhookSecret: "w", clientId: "c", clientSecret: "s" };
  const real = new GithubImpl(app, (async () => reply()) as unknown as typeof fetch);
  await assert.rejects(real.refreshUserToken("r"), (e: GithubError) => e.status === 400);
  reply = () => new Response(JSON.stringify({ message: "unavailable" }), { status: 503 });
  await assert.rejects(real.refreshUserToken("r"), (e: GithubError) => e.status === 503);
  reply = () => new Response('{"access_tok');
  await assert.rejects(real.refreshUserToken("r"), (e: GithubError) => e.status === 502 && !githubUnavailable(e), "a cut-off answer is no refusal");
  for (const odd of ["null", '{"access_token":true}', '{"access_token":"a","refresh_token":true}']) {
    reply = () => new Response(odd);
    await assert.rejects(real.refreshUserToken("r"), (e: GithubError) => e.status === 502 && !githubUnavailable(e), odd);
  }
});

test("a sign-in without its state, a failed provider sign-in or a forged link cookie lets nobody in", async () => {
  const { db, sso, server, viaProvider, viaGithub } = setup();
  const noState = await server.request("/auth/with/sso/callback?code=idp-code&state=x", { headers: { Cookie: "gs_signin=sso.y" } });
  assert.equal(noState.headers.get("location"), "/?signin=failed");

  sso.next = new Error("invalid_grant");
  const failed = await viaProvider();
  assert.equal(failed.headers.get("location"), "/?signin=failed");
  assert.equal(cookies(failed).gs, undefined);

  sso.next = { subject: "user_2", email: "eve@acme.test" };
  const link = cookies(await viaProvider()).gs_link ?? "";
  const forged = Buffer.from(JSON.stringify({ m: "sso", s: "user_3", e: null, t: Date.now() + 60_000 })).toString("base64url");
  await viaGithub(`; gs_link=${forged}.${link.split(".")[1]}`);
  assert.equal(db.identityUser("sso", "user_3"), undefined, "a cookie with another payload is ignored");
  assert.equal((await server.request("/auth/with/nope")).headers.get("location"), "/");
});

test("an instance without other sign-ins seals the token for membership checks", async () => {
  const db = new Db(":memory:");
  const { gh } = github();
  const server = createApp({ config, db, github: () => gh as unknown as Github, githubReady: () => true });
  const res = await server.request("/auth/github/callback?state=st&code=c", { headers: { Cookie: "gs_oauth=st" } });
  assert.match(cookies(res).gs ?? "", /^[0-9a-f]{64}$/);
  assert.ok(db.githubToken(1) && !db.githubToken(1)?.includes("access-1"));
});

function oauthToken(db: Db) {
  db.saveOAuthGrant("code", 1, "client", "editor", "redirect", "challenge", Date.now() + 60_000, "read write");
  const token = db.exchangeOAuthGrant("code", "client", "redirect", "challenge", "read write", 1);
  assert.ok(typeof token !== "string");
  return token;
}

test("an existing session and both agent credentials lose project access after a missed webhook", async () => {
  const { db, gh, server, viaGithub } = setup();
  const session = cookies(await viaGithub("", false)).gs;
  const web = { Cookie: `gs=${session}` };
  const project = db.createProject({ owner_id: 1, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  const personal = db.createToken(1, "editor").token;
  const oauth = oauthToken(db).access;
  const previousGrants = db.repos(1);
  gh.userRepos = async () => [];
  db.sql.prepare("update users set repos_synced = ?").run(new Date(Date.now() - 301_000).toISOString());
  assert.equal((await server.request(`/api/projects/${project}`, { headers: web })).status, 404);
  for (const token of [personal, oauth]) {
    db.setRepos(1, previousGrants);
    db.sql.prepare("update users set repos_synced = ?").run(new Date(Date.now() - 301_000).toISOString());
    const res = await server.request("/mcp", { method: "POST", headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_projects" } }) });
    assert.equal(res.status, 200);
    assert.doesNotMatch(await res.text(), /acme\/shop/);
  }
});

test("a project write rechecks a fresh sign-in and a GitHub outage fails closed", async () => {
  const { db, gh, server, viaGithub } = setup();
  const web = { Cookie: `gs=${cookies(await viaGithub("", false)).gs}`, "x-gespann": "1" };
  const project = db.createProject({ owner_id: 1, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  const changeGate = () => server.request(`/api/projects/${project}/gate`, { method: "POST", headers: web, body: '{"gate":true}' });
  gh.userRepos = async () => { throw new GithubError(503, "unavailable"); };
  assert.equal((await changeGate()).status, 503);
  gh.userRepos = async () => [];
  assert.equal((await changeGate()).status, 404);
  assert.equal(db.project(project)?.gate, 0);
});

test("operator revocation ends browser and agent credentials and prevents OAuth renewal", async () => {
  const { db, viaGithub } = setup();
  const session = cookies(await viaGithub("", false)).gs!;
  const token = db.createToken(1, "editor").token;
  const oauth = oauthToken(db);
  const server = createApp({ db, config: { ...config, adminToken: "operator-test" }, github: () => github().gh as unknown as Github, githubReady: () => true });
  assert.equal((await server.request("/ops/users/7/revoke", { method: "POST" })).status, 404);
  assert.equal((await server.request("/ops/users/7/revoke", { method: "POST", headers: { Authorization: "Bearer operator-test" } })).status, 200);
  assert.equal(db.sessionUser(session), undefined);
  assert.equal(db.tokenUser(token), undefined);
  assert.equal(db.tokenUser(oauth.access), undefined);
  assert.equal(db.refreshOAuthToken(oauth.refresh, "client", () => true), "unknown");
  assert.deepEqual(db.repos(1), []);
  assert.equal(db.githubToken(1), null);
});

test("a GitHub outage preserves confirmed reads for at most one hour", async () => {
  const { db, gh, server, viaGithub } = setup();
  const headers = { Cookie: `gs=${cookies(await viaGithub("", false)).gs}` };
  const project = db.createProject({ owner_id: 1, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  gh.userRepos = async () => { throw new GithubError(503, "unavailable"); };
  const age = (minutes: number) => db.sql.prepare("update users set repos_synced = ?").run(new Date(Date.now() - minutes * 60_000).toISOString());
  age(50);
  assert.equal((await server.request(`/api/projects/${project}`, { headers })).status, 200);
  age(61);
  assert.equal((await server.request(`/api/projects/${project}`, { headers })).status, 503);
  assert.deepEqual(db.projects(1), []);
});

for (const endpoint of ["user", "userRepos"] as const) {
  for (const status of [403, 429]) {
    test(`a rate-limited ${endpoint} (${status}) requires independent repository confirmation`, async (t) => {
      const { db, gh, server, viaGithub } = setup();
      const headers = { Cookie: `gs=${cookies(await viaGithub("", false)).gs}` };
      const age = () => db.sql.prepare("update users set repos_synced = ?").run(new Date(Date.now() - 600_000).toISOString());
      const read = () => server.request("/api/repos", { headers });
      gh[endpoint] = async () => { throw new GithubError(status, "rate limited", status === 403 ? new Headers({ "retry-after": "60" }) : undefined); };
      age();
      assert.equal((await read()).status, 503);
      let now = Date.now() + 60_000;
      t.mock.method(Date, "now", () => now);
      Object.assign(gh, {
        asInstallation: async () => ({ id: 1, full_name: "acme/shop", private: true, default_branch: "main" }),
        collaboratorPermission: async (installation: number, repo: string, login: string) => {
          assert.deepEqual([installation, repo, login], [9, "acme/shop", "tobi"]);
          return { permission: "read", user: { id: 7 } };
        },
      });
      assert.equal((await read()).status, 200);
      assert.deepEqual(db.repos(1).map(r => r.role), ["read"]);
      now += 60_000;
      age();
      Object.assign(gh, { collaboratorPermission: async () => ({ permission: "none", user: { id: 7 } }) });
      assert.equal((await read()).status, 200);
      assert.deepEqual(db.repos(1), []);
    });
  }
}

test("a throttled refresh bounds repository checks and waits before retrying", async (t) => {
  const { db, gh, server, viaGithub } = setup();
  const headers = { Cookie: `gs=${cookies(await viaGithub("", false)).gs}` };
  const [repo] = db.repos(1);
  assert.ok(repo);
  const grants = Array.from({ length: 40 }, (_, i) => ({ ...repo, repo_id: i + 1, full_name: `acme/r${i + 1}` }));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let users = 0;
  let lookups = 0;
  let active = 0;
  let peak = 0;
  gh.user = async () => { users++; throw new GithubError(429, "rate limited"); };
  Object.assign(gh, {
    asInstallation: async (_installation: number, _method: string, path: string) => {
      lookups++;
      peak = Math.max(peak, ++active);
      await new Promise<void>(resolve => setImmediate(resolve));
      active--;
      const id = Number(path.split("/").pop());
      return { id, full_name: `acme/r${id}`, private: true, default_branch: "main" };
    },
    collaboratorPermission: async () => ({ permission: "read", user: { id: 7 } }),
  });
  const seed = (count: number) => {
    db.setRepos(1, grants.slice(0, count));
    db.sql.prepare("update users set repos_synced = null").run();
  };
  const read = async () => (await server.request("/api/repos", { headers })).status;
  const write = () => server.request("/api/projects/999/rerun", { method: "POST", headers: { ...headers, "x-gespann": "1" } });
  seed(40);
  const denied = await write();
  assert.equal(denied.status, 503);
  assert.equal((await denied.json()).error, `GitHub is limiting your account right now; try again after ${new Date(now + 60_000).toISOString()}.`);
  for (let i = 0; i < 10; i++) {
    assert.equal(await read(), 503);
    now += 6_000;
  }
  assert.deepEqual([users, lookups], [1, 0]);
  seed(20);
  assert.equal(await read(), 200);
  for (let i = 0; i < 5; i++) {
    now += 10_000;
    assert.equal((await write()).status, 404);
    assert.equal(await read(), 200);
  }
  assert.deepEqual([users, lookups, peak], [2, 20, 4]);
  now += 10_000;
  assert.equal((await write()).status, 404);
  assert.deepEqual([users, lookups], [3, 40]);
});

test("an invalid repository response cannot start outage grace", async () => {
  const { db, gh, server, viaGithub } = setup();
  const headers = { Cookie: `gs=${cookies(await viaGithub("", false)).gs}` };
  db.sql.prepare("update users set repos_synced = ?").run(new Date(Date.now() - 600_000).toISOString());
  gh.userRepos = async () => { throw new TypeError("repositories is not iterable"); };
  assert.equal((await server.request("/api/repos", { headers })).status, 503);
});

test("a member event preserves other grants and the next request restores confirmed access", async () => {
  const { db, gh, server, viaGithub } = setup();
  const headers = { Cookie: `gs=${cookies(await viaGithub("", false)).gs}` };
  const project = db.createProject({ owner_id: 1, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  const [shop] = db.repos(1);
  assert.ok(shop);
  const grants = [shop, { ...shop, repo_id: 2, full_name: "acme/other" }];
  db.setRepos(1, grants);
  const peer = db.upsertUser({ github_id: 8, login: "peer", name: null, avatar: null });
  db.setRepos(peer.id, grants);
  const remove = (repository?: { id: number }) => installationEvent(db, () => gh as unknown as Github, "member", { action: "removed", member: { id: 7 }, repository });
  await remove({ id: 1 });
  assert.deepEqual(db.repos(1).map(r => r.repo_id), [2]);
  assert.equal(db.repos(peer.id).length, 2);
  assert.equal((await server.request(`/api/projects/${project}`, { headers })).status, 200);
  await remove();
  assert.equal(db.repos(1).length, 1, "a delivery without a repository cannot remove a grant");
});

test("background retry replaces outage grants without waiting for another request", async (t) => {
  const { db, gh, server, viaGithub } = setup();
  const headers = { Cookie: `gs=${cookies(await viaGithub("", false)).gs}` };
  const original = gh.userRepos;
  let calls = 0;
  gh.userRepos = async () => { calls++; throw new TypeError("fetch failed"); };
  db.sql.prepare("update users set repos_synced = ?").run(new Date(Date.now() - 600_000).toISOString());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.equal((await server.request("/api/repos", { headers })).status, 200);
  assert.equal((await server.request("/api/repos", { headers })).status, 200);
  assert.equal(calls, 1);
  gh.userRepos = async () => { calls++; return original(); };
  t.mock.timers.tick(60_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(db.user(1)?.repos_outage, 0);
  assert.ok(Date.parse(db.user(1)?.repos_synced ?? "") > Date.now() - 5_000);
});

test("an installation denial stays removed during a later outage", async () => {
  const { db, gh, server, viaGithub } = setup();
  const headers = { Cookie: `gs=${cookies(await viaGithub("", false)).gs}` };
  const shop = db.repos(1)[0]!;
  db.setRepos(1, [shop, { ...shop, repo_id: 2, installation_id: 10, full_name: "other/app" }]);
  db.sql.prepare("update users set repos_synced = ?").run(new Date(Date.now() - 600_000).toISOString());
  gh.userInstallations = async () => [{ id: 9, account: "acme" }, { id: 10, account: "other" }];
  let listed = 0;
  gh.userRepos = async () => { throw new GithubError(++listed === 1 ? 404 : 502, "listing unavailable"); };
  assert.equal((await server.request("/api/repos", { headers })).status, 200);
  assert.deepEqual(db.repos(1).map(r => r.repo_id), [2]);
});

test("a GitHub read still running when the account is deleted does not make the account again", async () => {
  const { db, gh, server, viaProvider, viaGithub } = setup();
  const session = cookies(await viaGithub(`; gs_link=${cookies(await viaProvider()).gs_link}`)).gs;
  const user = db.identityUser("sso", "user_1")!;
  db.sql.prepare("update users set repos_dirty = 'changed' where id = ?").run(user.id);
  let release = () => {};
  const paused = new Promise<void>((r) => (release = r));
  const who = gh.who;
  gh.user = async () => { await paused; return who; };
  const late = server.request("/api/projects", { headers: { Cookie: `gs=${session}`, "x-gespann": "1" } });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(db.deleteUser(user.id));
  release();
  await late;
  assert.equal(db.userByGithubId(7), undefined, "no account with that GitHub user");
  // Only the emptied row that keeps the newest id from being handed out again (id_holders) is left.
  assert.deepEqual(db.sql.prepare("select id, login, github_id from users").all().map((r) => ({ ...r })), [{ id: user.id, login: "deleted", github_id: -user.id }]);
  assert.equal(db.sql.prepare("select count(*) n from user_repos").get()?.n, 0);
});
