import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KEY_AGENTS } from "./agentkeys.js";
export const AGENT_PROVIDERS = ["codex", "openrouter", ...KEY_AGENTS];
/** SQL over `users`: the agent can run, on the provider the user chose. The orchestrator's db.rs has the same. */
export const AGENT_READY = "(case agent when 'openrouter' then openrouter_key is not null and openrouter_model is not null when 'claude' then claude_key is not null when 'copilot' then copilot_key is not null when 'grok' then grok_key is not null or grok_auth is not null else codex_state = 'connected' end)";
/** Agents that sign in with a device code in the orchestrator (`<agent>_login_state`, `<agent>_login`). */
export const SIGN_IN_AGENTS = ["copilot", "grok"];
export const PLATFORMS = ["linux", "macos"];
/** The lite user's `github_id`: GitHub numbers its users from 1, so it never meets a real account. */
export const LITE_GITHUB_ID = 0;
const SCHEMA = `
create table if not exists settings (key text primary key, value text not null);
create table if not exists users (
  id integer primary key, github_id integer unique not null, login text not null,
  name text, avatar text, created text not null);
create table if not exists sessions (
  id text primary key, user_id integer not null references users(id), created text not null, expires text not null);
create table if not exists user_repos (
  user_id integer not null, repo_id integer not null, installation_id integer not null, account text not null,
  full_name text not null, private integer not null, default_branch text not null,
  primary key (user_id, repo_id));
create table if not exists projects (
  id integer primary key, owner_id integer not null references users(id), installation_id integer not null,
  repo text not null unique, repo_id integer not null, default_branch text not null,
  criteria text not null default '', model text, sandbox_id text,
  codex text not null default 'none', codex_login text,
  setup text not null default 'none', setup_error text, recipe text, notes text,
  active integer not null default 0, created text not null);
create table if not exists runs (
  id integer primary key, project_id integer not null references projects(id), pr integer not null, title text,
  head text not null, base text not null, base_ref text not null,
  status text not null, outcome text, verdict text, check_run_id integer, comment_id integer,
  token text not null, files text not null default '[]',
  created text not null, started text, finished text, error text, conflict text, fork integer not null default 0);
create index if not exists runs_project on runs(project_id, id);
create table if not exists jobs (
  id integer primary key, project_id integer not null references projects(id), kind text not null,
  status text not null, run_id integer references runs(id),
  created text not null, started text, finished text, error text, log text not null default '');
create index if not exists jobs_status on jobs(status, id);
create table if not exists holds (
  project_id integer not null references projects(id), pr integer not null,
  held integer not null default 0, approved_by text, approved_head text, comment_id integer, updated text not null,
  test_head text, test_by text, wait_head text, wait_check integer, scan_head text, scan text,
  primary key (project_id, pr));
create table if not exists pulls (
  project_id integer not null references projects(id), pr integer not null,
  closed text not null, merged integer not null default 0,
  primary key (project_id, pr));
create table if not exists slots (
  id integer primary key, project_id integer not null references projects(id), sandbox_id text not null,
  job_id integer, bundle integer not null default 0, fork integer not null default 0);
create table if not exists api_tokens (
  id integer primary key, user_id integer not null references users(id), name text not null,
  hash text not null unique, hint text not null, created text not null, last_used text);
create table if not exists alert_rules (
  user_id integer not null references users(id), category text not null, "on" integer not null, after integer not null,
  primary key (user_id, category));
create table if not exists alert_streaks (
  project_id integer not null references projects(id), category text not null,
  count integer not null default 0, mailed integer not null default 0, primary key (project_id, category));
create table if not exists identities (
  provider text not null, subject text not null, user_id integer not null references users(id),
  email text, created text not null, primary key (provider, subject));
create table if not exists project_access (
  project_id integer not null references projects(id), name text not null,
  sealed text not null, hint text not null, updated text not null, primary key (project_id, name));
create table if not exists releases (
  id integer primary key autoincrement, project_id integer not null references projects(id), token text not null unique,
  start_day text not null, end_day text not null, instructions text not null default '', content text not null,
  job_id integer, published text, created text not null, updated text not null);
create index if not exists releases_project on releases(project_id, id);
create table if not exists report_mails (
  project_id integer not null references projects(id), week text not null, sent text not null, primary key (project_id, week));
`;
/** An OAuth access token lives this long; the agent renews it with its refresh token. */
export const ACCESS_SECONDS = 3600;
/** A refresh token stays valid this long after the last renewal. */
const REFRESH_DAYS = 30;
const tokenHash = (raw) => createHash("sha256").update(raw).digest("hex");
/**
 * `gsr_<sign-in id>_<sign-in secret>_<random>`: the secret stays the same across renewals, so a spent
 * token is told apart from a made-up one.
 */
const refreshToken = (id, family) => `gsr_${id}_${family}_${randomBytes(24).toString("hex")}`;
export const now = () => new Date().toISOString();
export class Db {
    sql;
    constructor(path) {
        if (path !== ":memory:")
            mkdirSync(dirname(path), { recursive: true });
        this.sql = new DatabaseSync(path);
        this.sql.exec("pragma journal_mode = wal; pragma foreign_keys = on; pragma busy_timeout = 5000;");
        this.sql.exec(SCHEMA);
        // Columns added after the first deploy.
        const cols = new Set(this.sql.prepare("pragma table_info(users)").all().map((c) => c.name));
        for (const [name, def] of [
            ["codex_state", "text not null default 'none'"],
            ["codex_login", "text"],
            ["codex_auth", "text"],
            ["codex_account", "text"],
            ["codex_model", "text"],
            ["repos_synced", "text"],
            ["max_jobs", "integer"],
            ["job_cap", "integer"],
            ["job_priority", "integer"],
            ["agent", "text not null default 'codex'"],
            ["openrouter_key", "text"],
            ["openrouter_label", "text"],
            ["openrouter_model", "text"],
            ["openrouter_context", "integer"],
            ...KEY_AGENTS.flatMap((a) => [[`${a}_key`, "text"], [`${a}_label`, "text"], [`${a}_model`, "text"]]),
            ...SIGN_IN_AGENTS.flatMap((a) => [[`${a}_login_state`, "text"], [`${a}_login`, "text"]]),
            ["grok_auth", "text"],
            ["email", "text"],
            ["email_source", "text"],
            ["email_pending", "text"],
            ["github_token", "text"],
            ["linear_key", "text"],
            ["linear_workspace", "text"],
            ["jira_url", "text"],
            ["jira_user", "text"],
            ["jira_token", "text"],
            ["jira_site", "text"],
        ]) {
            if (cols.has(name))
                continue;
            try {
                this.sql.exec(`alter table users add column ${name} ${def}`);
            }
            catch (err) {
                // The orchestrator adds the same columns and may have done so since `table_info` was read.
                if (!String(err.message).includes("duplicate column"))
                    throw err;
            }
        }
        const pcols = new Set(this.sql.prepare("pragma table_info(projects)").all().map((c) => c.name));
        if (!pcols.has("suggestion"))
            this.sql.exec("alter table projects add column suggestion text");
        if (!pcols.has("bundle"))
            this.sql.exec("alter table projects add column bundle integer not null default 0");
        if (!pcols.has("source"))
            this.sql.exec("alter table projects add column source text");
        if (!pcols.has("viewports"))
            this.sql.exec("alter table projects add column viewports text not null default ''");
        if (!pcols.has("platform"))
            this.sql.exec("alter table projects add column platform text not null default 'linux'");
        // Existing projects start private: stored repository lists may be old. The next job's live check, sign-in or webhook sets the real value.
        if (!pcols.has("private"))
            this.sql.exec("alter table projects add column private integer not null default 1");
        if (!pcols.has("branches"))
            this.sql.exec("alter table projects add column branches text");
        if (!pcols.has("gate")) {
            // New projects start with the gate off; projects from before the setting keep the gate they had.
            this.sql.exec("alter table projects add column gate integer not null default 0");
            this.sql.exec("update projects set gate = 1");
        }
        if (!pcols.has("target_images"))
            this.sql.exec("alter table projects add column target_images integer not null default 1");
        if (!pcols.has("kits"))
            this.sql.exec("alter table projects add column kits text not null default ''");
        const tcols = new Set(this.sql.prepare("pragma table_info(api_tokens)").all().map((c) => c.name));
        for (const [name, def] of [
            ["client", "text"],
            ["refresh_hash", "text"],
            ["expires", "text"],
            ["family", "text"],
            // 1: made after agents could set gespann up, so its person agreed to that; older sign-ins and tokens only read and rerun.
            ["setup", "integer not null default 0"],
        ]) {
            if (!tcols.has(name))
                this.sql.exec(`alter table api_tokens add column ${name} ${def}`);
        }
        this.sql.exec("create unique index if not exists api_tokens_refresh on api_tokens(refresh_hash)");
        const rcols = new Set(this.sql.prepare("pragma table_info(runs)").all().map((c) => c.name));
        if (!rcols.has("progress"))
            this.sql.exec("alter table runs add column progress text");
        if (!rcols.has("media_cleared"))
            this.sql.exec("alter table runs add column media_cleared text");
        if (!rcols.has("conflict"))
            this.sql.exec("alter table runs add column conflict text");
        if (!rcols.has("fork"))
            this.sql.exec("alter table runs add column fork integer not null default 0");
        const scols = new Set(this.sql.prepare("pragma table_info(slots)").all().map((c) => c.name));
        try {
            if (!scols.has("fork"))
                this.sql.exec("alter table slots add column fork integer not null default 0");
        }
        catch (err) {
            // The orchestrator adds the same column and may have done so since `table_info` was read.
            if (!String(err.message).includes("duplicate column"))
                throw err;
        }
        const ucols = new Set(this.sql.prepare("pragma table_info(pulls)").all().map((c) => c.name));
        if (!ucols.has("title"))
            this.sql.exec("alter table pulls add column title text");
        if (!rcols.has("branch"))
            this.sql.exec("alter table runs add column branch text");
        if (!rcols.has("summary"))
            this.sql.exec("alter table runs add column summary text");
        const hcols = new Set(this.sql.prepare("pragma table_info(holds)").all().map((c) => c.name));
        if (!hcols.has("comment_id"))
            this.sql.exec("alter table holds add column comment_id integer");
        for (const [name, def] of [
            ["test_head", "text"],
            ["test_by", "text"],
            ["wait_head", "text"],
            ["wait_check", "integer"],
            ["scan_head", "text"],
            ["scan", "text"],
        ]) {
            if (!hcols.has(name))
                this.sql.exec(`alter table holds add column ${name} ${def}`);
        }
        const jcols = new Set(this.sql.prepare("pragma table_info(jobs)").all().map((c) => c.name));
        for (const [name, def] of [
            ["restarts", "integer not null default 0"],
            ["heartbeat", "text"],
            ["procs", "text not null default '[]'"],
            ["not_before", "text"],
            ["ended_noted", "text"],
            ["waiting", "text"],
            ["waiting_priority", "integer"],
        ]) {
            if (!jcols.has(name))
                this.sql.exec(`alter table jobs add column ${name} ${def}`);
        }
    }
    codex(userId) {
        return this.one("select codex_state, codex_login, codex_account, codex_model from users where id = ?", userId);
    }
    setCodex(userId, fields) {
        const keys = Object.keys(fields);
        if (!keys.length)
            return;
        this.run(`update users set ${keys.map((k) => `${k} = ?`).join(", ")} where id = ?`, ...keys.map((k) => fields[k] ?? null), userId);
    }
    /** The user's agent provider and their connections, without the keys. */
    agent(userId) {
        const keyCols = [
            ...KEY_AGENTS.map((a) => `${a}_key is not null as ${a}_has, ${a}_label, ${a}_model`),
            ...SIGN_IN_AGENTS.map((a) => `${a}_login_state, ${a}_login`),
            "grok_auth is not null as grok_signed_in",
        ].join(", ");
        const r = this.one(`select agent, openrouter_key is not null as has_key, openrouter_label, openrouter_model, openrouter_context, ${keyCols}, ${AGENT_READY} as ready from users where id = ?`, userId);
        if (!r)
            return undefined;
        const s = (k) => (typeof r[k] === "string" ? r[k] : null);
        const login = (a) => {
            const state = s(`${a}_login_state`);
            if (!state)
                return null;
            let progress = { url: null, code: null, lines: "" };
            try {
                progress = { ...progress, ...JSON.parse(s(`${a}_login`) ?? "{}") };
            }
            catch {
                // A half-written progress: the state alone.
            }
            return { state, ...progress };
        };
        const keyed = Object.fromEntries(KEY_AGENTS.map((a) => [a, { connected: !!r[`${a}_has`] || (a === "grok" && !!r.grok_signed_in), label: s(`${a}_label`), model: s(`${a}_model`), login: login(a) }]));
        const agent = AGENT_PROVIDERS.find((p) => p === r.agent) ?? "codex";
        return { agent, openrouter: !!r.has_key, openrouter_label: s("openrouter_label"), openrouter_model: s("openrouter_model"), openrouter_context: typeof r.openrouter_context === "number" ? r.openrouter_context : null, ready: !!r.ready, ...keyed };
    }
    setAgent(userId, fields) {
        const keys = Object.keys(fields);
        if (!keys.length)
            return;
        this.run(`update users set ${keys.map((k) => `${k} = ?`).join(", ")} where id = ?`, ...keys.map((k) => fields[k] ?? null), userId);
    }
    /** Sets a key agent's sealed key, its label or its model. */
    setKeyAgent(userId, agent, fields) {
        const keys = Object.keys(fields);
        if (!keys.length)
            return;
        this.run(`update users set ${keys.map((k) => `${agent}_${k} = ?`).join(", ")} where id = ?`, ...keys.map((k) => fields[k] ?? null), userId);
    }
    /** The agent of the user's projects can run: Codex connected, or an OpenRouter key and model. */
    agentReady(userId) {
        return this.agent(userId)?.ready ?? false;
    }
    /** The user's Linear API key, sealed (linear.ts), and its workspace as JSON {name, urlKey}. */
    linear(userId) {
        return this.one("select linear_key, linear_workspace from users where id = ?", userId);
    }
    setLinear(userId, key, workspace) {
        this.run("update users set linear_key = ?, linear_workspace = ? where id = ?", key, workspace, userId);
    }
    /** The user's Jira: base URL, user (empty for a personal access token), the token sealed, and the site as JSON (jira.ts JiraSite). */
    jira(userId) {
        return this.one("select jira_url, jira_user, jira_token, jira_site from users where id = ?", userId);
    }
    setJira(userId, j) {
        this.run("update users set jira_url = ?, jira_user = ?, jira_token = ?, jira_site = ? where id = ?", j?.url ?? null, j?.user ?? null, j?.token ?? null, j?.site ?? null, userId);
    }
    one(q, ...p) {
        return this.sql.prepare(q).get(...p);
    }
    all(q, ...p) {
        return this.sql.prepare(q).all(...p);
    }
    run(q, ...p) {
        return Number(this.sql.prepare(q).run(...p).lastInsertRowid);
    }
    setting(key) {
        return this.one("select value from settings where key = ?", key)?.value;
    }
    setSetting(key, value) {
        this.run("insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value", key, value);
    }
    upsertUser(u) {
        this.run("insert into users (github_id, login, name, avatar, created) values (?, ?, ?, ?, ?) on conflict(github_id) do update set login = excluded.login, name = excluded.name, avatar = excluded.avatar", u.github_id, u.login, u.name, u.avatar, now());
        return this.one("select * from users where github_id = ?", u.github_id);
    }
    /**
     * An address a sign-in vouches for (GitHub's verified primary address, or another sign-in's). It
     * fills an empty address and follows changes at the same source, but never replaces one the user
     * chose themselves or another source gave.
     */
    offerEmail(userId, email, source) {
        this.run("update users set email = ?, email_source = ? where id = ? and (email is null or email_source = ?)", email, source, userId, source);
    }
    /** An address the user typed; it counts once they open the link mailed to it (`confirmEmail`). */
    setPendingEmail(userId, email) {
        this.run("update users set email_pending = ? where id = ?", email, userId);
    }
    /** The link in the confirmation mail was opened: false when the user has since typed another address. */
    confirmEmail(userId, email) {
        return Number(this.sql.prepare("update users set email = ?, email_source = 'user', email_pending = null where id = ? and email_pending = ?").run(email, userId, email).changes) > 0;
    }
    alertRules(userId) {
        return this.all('select category, "on", after from alert_rules where user_id = ?', userId);
    }
    setAlertRule(userId, r) {
        this.run('insert into alert_rules (user_id, category, "on", after) values (?, ?, ?, ?) on conflict(user_id, category) do update set "on" = excluded."on", after = excluded.after', userId, r.category, r.on, r.after);
    }
    /** One more job of the project in this category; the streak as it is now. */
    bumpStreak(projectId, category) {
        this.run("insert into alert_streaks (project_id, category, count) values (?, ?, 1) on conflict(project_id, category) do update set count = count + 1", projectId, category);
        return this.one("select count, mailed from alert_streaks where project_id = ? and category = ?", projectId, category);
    }
    /** A job of the project ended outside these categories: their streaks start over. */
    endStreaks(projectId, categories) {
        for (const c of categories)
            this.run("delete from alert_streaks where project_id = ? and category = ?", projectId, c);
    }
    /** The keys stored for a project's outside services (docs/access.md), without the keys. */
    accessKeys(projectId) {
        return this.all("select name, hint, updated from project_access where project_id = ? order by name", projectId);
    }
    /** Stores a sealed key for one outside service; replaces the one before. */
    setAccessKey(projectId, name, sealed, hint) {
        this.run("insert into project_access (project_id, name, sealed, hint, updated) values (?, ?, ?, ?, ?) on conflict(project_id, name) do update set sealed = excluded.sealed, hint = excluded.hint, updated = excluded.updated", projectId, name, sealed, hint, now());
    }
    /** Forgets one key; true when there was one. */
    deleteAccessKey(projectId, name) {
        return this.run("delete from project_access where project_id = ? and name = ?", projectId, name) > 0;
    }
    /** Marks the streak mailed; false when another call already did. */
    markStreakMailed(projectId, category) {
        return Number(this.sql.prepare("update alert_streaks set mailed = 1 where project_id = ? and category = ? and mailed = 0").run(projectId, category).changes) > 0;
    }
    createSession(id, userId, days = 7) {
        this.run("insert into sessions (id, user_id, created, expires) values (?, ?, ?, ?)", id, userId, now(), new Date(Date.now() + days * 86_400_000).toISOString());
    }
    user(id) {
        return this.one("select * from users where id = ?", id);
    }
    sessionUser(id) {
        return this.one("select u.* from sessions s join users u on u.id = s.user_id where s.id = ? and s.expires > ?", id, now());
    }
    deleteSession(id) {
        this.run("delete from sessions where id = ?", id);
    }
    /** The user a module's sign-in (provider, subject) is linked to. */
    identityUser(provider, subject) {
        return this.one("select u.* from identities i join users u on u.id = i.user_id where i.provider = ? and i.subject = ?", provider, subject);
    }
    /** Links a module's sign-in to a user; a later link of the same sign-in replaces it. */
    linkIdentity(provider, subject, userId, email) {
        this.run("insert into identities (provider, subject, user_id, email, created) values (?, ?, ?, ?, ?) on conflict(provider, subject) do update set user_id = excluded.user_id, email = excluded.email", provider, subject, userId, email, now());
    }
    /** The user's GitHub token, sealed; kept only on instances with other sign-ins, to re-read repositories. */
    githubToken(userId) {
        return this.one("select github_token from users where id = ?", userId)?.github_token ?? null;
    }
    setGithubToken(userId, sealed) {
        this.run("update users set github_token = ? where id = ?", sealed, userId);
    }
    /** Replaces the GitHub token only if it is still `from`; false when another sign-in changed it. */
    swapGithubToken(userId, from, to) {
        return Number(this.sql.prepare("update users set github_token = ? where id = ? and github_token = ?").run(to, userId, from).changes) > 0;
    }
    /** The repositories this user can access through the app, as GitHub reported at sign-in. */
    setRepos(userId, list) {
        this.run("delete from user_repos where user_id = ?", userId);
        this.run("update users set repos_synced = ? where id = ?", now(), userId);
        for (const r of list) {
            this.run("insert or replace into user_repos (user_id, repo_id, installation_id, account, full_name, private, default_branch) values (?, ?, ?, ?, ?, ?, ?)", userId, r.repo_id, r.installation_id, r.account, r.full_name, r.private ? 1 : 0, r.default_branch);
            this.run("update projects set private = ? where repo_id = ?", r.private ? 1 : 0, r.repo_id);
        }
    }
    /** The repository's visibility as a webhook reported it: a repository can switch between public and private. */
    setRepoPrivate(repoId, isPrivate) {
        this.run("update projects set private = ? where repo_id = ?", isPrivate ? 1 : 0, repoId);
        this.run("update user_repos set private = ? where repo_id = ?", isPrivate ? 1 : 0, repoId);
    }
    repos(userId) {
        return this.all("select repo_id, installation_id, account, full_name, private, default_branch from user_repos where user_id = ? order by account, full_name", userId);
    }
    /** The one user of a lite instance (login `local`), created when missing. */
    liteUser() {
        const found = this.one("select * from users where github_id = ?", LITE_GITHUB_ID);
        return found ?? this.upsertUser({ github_id: LITE_GITHUB_ID, login: "local", name: "Local", avatar: null });
    }
    /**
     * Projects the user can see: those whose repository the user has access to on GitHub, and the
     * user's own lite projects (a local repository has no GitHub access list).
     */
    projects(userId) {
        return this.all("select p.* from projects p where (p.source is not null and p.owner_id = ?) or (p.source is null and exists (select 1 from user_repos r where r.repo_id = p.repo_id and r.user_id = ?)) order by p.repo", userId, userId);
    }
    allProjects() {
        return this.all("select * from projects order by id");
    }
    project(id) {
        return this.one("select * from projects where id = ?", id);
    }
    /** The GitHub project of this repository; lite projects all have repo_id 0 and never match. */
    projectByRepoId(repoId) {
        return this.one("select * from projects where repo_id = ? and source is null", repoId);
    }
    canSee(userId, p) {
        if (p.source !== null)
            return p.owner_id === userId;
        return !!this.one("select 1 from user_repos where user_id = ? and repo_id = ?", userId, p.repo_id);
    }
    /** The lite project of the git repository at this path. */
    projectBySource(source) {
        return this.one("select * from projects where source = ?", source);
    }
    /**
     * A lite project for the repository at `source`: `local/<folder>`, with `-2`, `-3` … when another
     * project has that name already (`repo` is unique), and the base branch as its default branch.
     */
    createLiteProject(p) {
        const base = `local/${p.name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "repo"}`;
        let repo = base;
        for (let n = 2; this.one("select 1 from projects where repo = ?", repo); n++)
            repo = `${base}-${n}`;
        return this.run("insert into projects (owner_id, installation_id, repo, repo_id, default_branch, source, created) values (?, 0, ?, 0, ?, ?, ?)", p.owner_id, repo, p.default_branch, p.source, now());
    }
    /**
     * The `pr` number of a lite branch: the one its earlier runs have, else one more than the
     * project's highest, so every branch keeps its own number like a pull request.
     */
    prForBranch(projectId, branch) {
        const known = this.one("select pr from runs where project_id = ? and branch = ? order by id desc limit 1", projectId, branch);
        return known?.pr ?? (this.one("select max(pr) n from runs where project_id = ?", projectId)?.n ?? 0) + 1;
    }
    /** `private` defaults to true: a project counts as private until GitHub says the repository is public. */
    createProject(p) {
        return this.run("insert into projects (owner_id, installation_id, repo, repo_id, default_branch, private, created) values (?, ?, ?, ?, ?, ?, ?)", p.owner_id, p.installation_id, p.repo, p.repo_id, p.default_branch, p.private === false ? 0 : 1, now());
    }
    updateProject(id, fields) {
        const keys = Object.keys(fields);
        if (!keys.length)
            return;
        const values = keys.map((k) => fields[k] ?? null);
        this.run(`update projects set ${keys.map((k) => `${k} = ?`).join(", ")} where id = ?`, ...values, id);
    }
    /** Queues the one-time setup for projects that never had one: it needs nothing from the user but a ready agent. */
    autoSetup(ownerId) {
        if (!this.agentReady(ownerId))
            return;
        // Lite projects prepare their environment in their first run (no separate setup job).
        for (const p of this.all("select * from projects where owner_id = ? and setup = 'none' and source is null", ownerId)) {
            this.updateProject(p.id, { setup: "queued", setup_error: null });
            this.enqueue(p.id, "setup");
        }
    }
    enqueue(projectId, kind, runId = null) {
        return this.run("insert into jobs (project_id, kind, status, run_id, created) values (?, ?, 'queued', ?, ?)", projectId, kind, runId, now());
    }
    /** How many jobs of the user's projects may run at once; null leaves it to the sandbox host. */
    maxJobs(userId) {
        return this.one("select max_jobs from users where id = ?", userId)?.max_jobs ?? null;
    }
    setMaxJobs(userId, max) {
        this.run("update users set max_jobs = ? where id = ?", max, userId);
    }
    /**
     * Writes the server module's cap and priority per user (`users.job_cap`, `users.job_priority`), which the
     * orchestrator reads when it picks the next job.
     */
    publishJobCaps(cap, priority = () => 0) {
        for (const u of this.all("select id, login, job_cap, job_priority from users")) {
            const c = cap(u);
            if (c !== u.job_cap)
                this.run("update users set job_cap = ? where id = ?", c, u.id);
            const p = priority(u) || null;
            if (p !== u.job_priority)
                this.run("update users set job_priority = ? where id = ?", p, u.id);
        }
        // An owner whose priority rose since the server module set a wait (a plan bought) need not sit it out; CI waits keep theirs.
        this.run(`update jobs set not_before = null where status = 'queued' and waiting is not null and not_before is not null
         and coalesce(waiting_priority, 0) < coalesce((select u.job_priority from users u join projects p on p.owner_id = u.id where p.id = jobs.project_id), 0)`);
    }
    /** The user's jobs that hold a sandbox now, oldest first. */
    runningBoxes(userId) {
        return this.all(`select j.id as job_id, j.kind, j.project_id, p.repo, r.pr, (select s.sandbox_id from slots s where s.job_id = j.id order by s.id limit 1) as sandbox_id, j.started
         from jobs j join projects p on p.id = j.project_id left join runs r on r.id = j.run_id
        where p.owner_id = ? and j.status = 'running' and j.started is not null order by j.started, j.id`, userId);
    }
    /** Jobs of the user's projects that wait for a free sandbox, and runs that wait for their PR's other checks first. */
    queuedJobs(userId) {
        const r = this.one("select sum(j.not_before is null or j.waiting is not null) as sandbox, sum(j.not_before is not null and j.waiting is null) as checks from jobs j join projects p on p.id = j.project_id where p.owner_id = ? and j.status = 'queued'", userId);
        return { sandbox: r?.sandbox ?? 0, checks: r?.checks ?? 0 };
    }
    /**
     * How long the user's projects held sandboxes: from a job's start to its end, a running job up to
     * `at`. A job counts on the UTC day and month it started. The basis for billing by sandbox time.
     */
    boxTime(userId, at = new Date()) {
        const month = at.toISOString().slice(0, 7);
        const end = at.toISOString();
        const secs = `max(0, (julianday(min(coalesce(j.finished, ?), ?)) - julianday(j.started)) * 86400)`;
        const rows = this.all(`select substr(j.started, 1, 10) as day, sum(${secs}) as seconds, count(*) as jobs
         from jobs j join projects p on p.id = j.project_id
        where p.owner_id = ? and j.started is not null and substr(j.started, 1, 7) = ? group by day order by day`, end, end, userId, month);
        const total = this.one(`select sum(${secs}) as seconds from jobs j join projects p on p.id = j.project_id where p.owner_id = ? and j.started is not null`, end, end, userId);
        const [y, m] = month.split("-").map(Number);
        const length = new Date(Date.UTC(y, m, 0)).getUTCDate();
        const byDay = new Map(rows.map((r) => [r.day, r.seconds]));
        const days = Array.from({ length }, (_, i) => {
            const day = `${month}-${String(i + 1).padStart(2, "0")}`;
            return { day, seconds: Math.round(byDay.get(day) ?? 0) };
        });
        return { month, days, monthSeconds: days.reduce((a, d) => a + d.seconds, 0), totalSeconds: Math.round(total?.seconds ?? 0), jobs: rows.reduce((a, r) => a + r.jobs, 0) };
    }
    slots(projectId) {
        return this.all("select * from slots where project_id = ? order by id", projectId);
    }
    job(id) {
        return this.one("select * from jobs where id = ?", id);
    }
    /**
     * Moves the project to another platform and resets what belonged to the old one (setup, recipe, its
     * sandbox), unless a job of it is queued or running. In one statement, so no job starts in between.
     */
    switchPlatform(projectId, platform) {
        const r = this.sql
            .prepare(`update projects set platform = ?, setup = 'none', setup_error = null, recipe = null, notes = null, bundle = 0, sandbox_id = null
         where id = ? and not exists (select 1 from jobs where project_id = ? and status in ('queued', 'running'))`)
            .run(platform, projectId, projectId);
        return Number(r.changes) > 0;
    }
    /** The project's newest job of one kind. */
    lastJob(projectId, kind) {
        return this.one("select * from jobs where project_id = ? and kind = ? order by id desc limit 1", projectId, kind);
    }
    jobs(projectId, limit = 20) {
        return this.all("select * from jobs where project_id = ? order by id desc limit ?", projectId, limit);
    }
    /** Runs of the project that wait in the queue for their PR's other checks (CI), not for a sandbox. */
    runsWaitingForChecks(projectId) {
        return new Set(this.all("select run_id from jobs where project_id = ? and status = 'queued' and run_id is not null and not_before is not null and waiting is null", projectId).map((j) => j.run_id));
    }
    /** Puts a running job that has not touched a sandbox back into the queue until `until`; the wait is no sandbox time. */
    deferJob(id, until) {
        this.run("update jobs set status = 'queued', started = null, heartbeat = null, not_before = ?, waiting = null where id = ? and status = 'running'", until, id);
    }
    /** Marks the job's end as told to the server module; false when it already was. */
    noteEnded(id) {
        return Number(this.sql.prepare("update jobs set ended_noted = ? where id = ? and ended_noted is null").run(now(), id).changes) > 0;
    }
    appendLog(id, line) {
        this.run("update jobs set log = substr(log || ?, -200000) where id = ?", `${now().slice(11, 19)} ${line}\n`, id);
    }
    createRun(r) {
        return this.run("insert into runs (project_id, pr, title, head, base, base_ref, status, token, created, fork, branch, summary) values (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)", r.project_id, r.pr, r.title, r.head, r.base, r.base_ref, r.token, now(), r.fork ? 1 : 0, r.branch ?? null, r.summary ?? null);
    }
    /** Cancels the PR's queued runs: a newer push supersedes them, or the PR was merged or closed. */
    cancelQueuedRuns(projectId, pr, reason = "superseded by a newer push", only) {
        const runs = this.all("select * from runs where project_id = ? and pr = ? and status = 'queued'", projectId, pr).filter((r) => only === undefined || r.id === only);
        for (const r of runs) {
            this.run("update runs set status = 'cancelled', finished = ?, error = ? where id = ?", now(), reason, r.id);
            this.run("update jobs set status = 'cancelled', finished = ? where run_id = ? and status = 'queued'", now(), r.id);
        }
        return runs;
    }
    /**
     * A newer push supersedes the PR's queued and running runs: one test per PR at a time, the newest.
     * A running run's job keeps its sandbox until the worker sees the cancel and has torn the copy down.
     */
    supersedeRuns(projectId, pr) {
        const reason = "superseded by a newer push";
        const running = this.all("select * from runs where project_id = ? and pr = ? and status = 'running'", projectId, pr);
        for (const r of running)
            this.run("update runs set status = 'cancelled', finished = ?, error = ? where id = ?", now(), reason, r.id);
        return [...this.cancelQueuedRuns(projectId, pr, reason), ...running];
    }
    run_(id) {
        return this.one("select * from runs where id = ?", id);
    }
    /** How often this PR head was tested or queued, superseded runs not counted. */
    runsAtHead(projectId, pr, head) {
        return this.one("select count(*) n from runs where project_id = ? and pr = ? and head = ? and status != 'cancelled'", projectId, pr, head)?.n ?? 0;
    }
    /** The newest run of this PR head that was not superseded. */
    runForHead(projectId, pr, head) {
        return this.one("select * from runs where project_id = ? and pr = ? and head = ? and status != 'cancelled' order by id desc limit 1", projectId, pr, head);
    }
    /** The queued or running run of this PR head, if one is. */
    liveRunForHead(projectId, pr, head) {
        return this.one("select * from runs where project_id = ? and pr = ? and head = ? and status in ('queued', 'running') order by id desc limit 1", projectId, pr, head);
    }
    /** gespann keeps one comment per PR and edits it with each new result. */
    prComment(projectId, pr) {
        return (this.hold(projectId, pr)?.comment_id ??
            this.one("select comment_id from runs where project_id = ? and pr = ? and comment_id is not null order by id desc limit 1", projectId, pr)?.comment_id ??
            null);
    }
    /** The newest run whose result is in this comment (one comment per PR, edited by each run). */
    runWithComment(projectId, pr, commentId) {
        return this.one("select * from runs where project_id = ? and pr = ? and comment_id = ? order by id desc limit 1", projectId, pr, commentId);
    }
    /** PRs gespann holds as drafts right now. */
    heldPrs(projectId) {
        return this.all("select pr from holds where project_id = ? and held = 1", projectId).map((h) => h.pr);
    }
    hold(projectId, pr) {
        return this.one("select * from holds where project_id = ? and pr = ?", projectId, pr);
    }
    setHold(projectId, pr, fields) {
        const h = this.hold(projectId, pr) ?? { held: 0, approved_by: null, approved_head: null, comment_id: null, test_head: null, test_by: null, wait_head: null, wait_check: null, scan_head: null, scan: null };
        const next = { ...h, ...fields };
        this.run("insert into holds (project_id, pr, held, approved_by, approved_head, comment_id, test_head, test_by, wait_head, wait_check, scan_head, scan, updated) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (project_id, pr) do update set held = excluded.held, approved_by = excluded.approved_by, approved_head = excluded.approved_head, comment_id = excluded.comment_id, test_head = excluded.test_head, test_by = excluded.test_by, wait_head = excluded.wait_head, wait_check = excluded.wait_check, scan_head = excluded.scan_head, scan = excluded.scan, updated = excluded.updated", projectId, pr, next.held, next.approved_by, next.approved_head, next.comment_id, next.test_head, next.test_by, next.wait_head, next.wait_check, next.scan_head, next.scan, now());
    }
    /** Creates a token and returns it; it cannot be read again. */
    createToken(userId, name) {
        const token = `gsp_${randomBytes(24).toString("hex")}`;
        const id = this.run("insert into api_tokens (user_id, name, hash, hint, created, setup) values (?, ?, ?, ?, ?, 1)", userId, name, tokenHash(token), token.slice(-4), now());
        return { id, token };
    }
    tokens(userId) {
        return this.all("select id, name, hint, created, last_used, client from api_tokens where user_id = ? order by id desc", userId);
    }
    /** How many personal tokens a user has (OAuth sign-ins do not count). */
    personalTokens(userId) {
        return this.one("select count(*) as n from api_tokens where user_id = ? and client is null", userId)?.n ?? 0;
    }
    /** Starts an agent's OAuth sign-in: an access token and a refresh token, returned once. */
    createOAuthToken(userId, client, name) {
        // Sign-ins nobody renewed for a month cannot be renewed any more: drop them.
        this.run("delete from api_tokens where user_id = ? and client is not null and expires < ?", userId, new Date(Date.now() - REFRESH_DAYS * 86_400_000).toISOString());
        const access = `gsp_${randomBytes(24).toString("hex")}`;
        const id = this.run("insert into api_tokens (user_id, name, hash, hint, created, client, expires, setup) values (?, ?, ?, ?, ?, ?, ?, 1)", userId, name, tokenHash(access), access.slice(-4), now(), client, new Date(Date.now() + ACCESS_SECONDS * 1000).toISOString());
        const family = randomBytes(16).toString("hex");
        const refresh = refreshToken(id, family);
        this.run("update api_tokens set refresh_hash = ?, family = ? where id = ?", tokenHash(refresh), tokenHash(family), id);
        return { access, refresh };
    }
    /**
     * Renews an OAuth sign-in: both tokens are replaced, the old refresh token stops working. When
     * `allowed` rejects the user, nothing changes and the result says so. A refresh token that was
     * already used ends the sign-in: either the agent or a thief holds a copy (RFC 9700 4.14.2).
     */
    refreshOAuthToken(refresh, client, allowed) {
        // A refresh token names its sign-in, so an old one is recognised however many renewals ago it was spent.
        const [, id, family] = /^gsr_(\d+)_([0-9a-f]{32})_[0-9a-f]{48}$/.exec(refresh) ?? [];
        const row = id ? this.one("select id, user_id, expires, refresh_hash, family from api_tokens where id = ? and client = ?", Number(id), client) : undefined;
        if (!row || row.family !== tokenHash(family))
            return "unknown";
        if (row.refresh_hash !== tokenHash(refresh)) {
            this.run("delete from api_tokens where id = ?", row.id);
            return "unknown";
        }
        if (Date.parse(row.expires) < Date.now() - REFRESH_DAYS * 86_400_000) {
            this.run("delete from api_tokens where id = ?", row.id);
            return "unknown";
        }
        if (!allowed(this.one("select * from users where id = ?", row.user_id)))
            return "denied";
        const access = `gsp_${randomBytes(24).toString("hex")}`;
        const next = refreshToken(row.id, family);
        this.run("update api_tokens set hash = ?, hint = ?, refresh_hash = ?, expires = ? where id = ?", tokenHash(access), access.slice(-4), tokenHash(next), new Date(Date.now() + ACCESS_SECONDS * 1000).toISOString(), row.id);
        return { access, refresh: next };
    }
    deleteToken(userId, id) {
        this.run("delete from api_tokens where user_id = ? and id = ?", userId, id);
    }
    /** The user a token belongs to; notes when it was used. */
    /** The token's person, and whether the token may set gespann up (`token_setup`). */
    tokenUser(raw) {
        if (!raw.startsWith("gsp_"))
            return undefined;
        const hash = tokenHash(raw);
        const user = this.one("select u.*, t.setup as token_setup from api_tokens t join users u on u.id = t.user_id where t.hash = ? and (t.expires is null or t.expires > ?)", hash, now());
        if (user)
            this.run("update api_tokens set last_used = ? where hash = ?", now(), hash);
        return user;
    }
    /** Marks the PR merged or closed (at `closed`), or open again with null. */
    setPrClosed(projectId, pr, closed) {
        if (!closed)
            this.run("delete from pulls where project_id = ? and pr = ?", projectId, pr);
        else
            this.run("insert into pulls (project_id, pr, closed, merged, title) values (?, ?, ?, ?, ?) on conflict (project_id, pr) do update set closed = excluded.closed, merged = excluded.merged, title = coalesce(excluded.title, pulls.title)", projectId, pr, closed.at, closed.merged ? 1 : 0, closed.title ?? null);
    }
    /** The project's PRs that are merged or closed, as far as gespann heard. */
    closedPrs(projectId) {
        return this.all("select pr, merged from pulls where project_id = ?", projectId).map((r) => ({ pr: r.pr, merged: r.merged === 1 }));
    }
    /** PRs with runs that gespann still counts as open, with their project's repo. Lite branches have no PR to ask about. */
    openPrsWithRuns() {
        return this.all("select distinct r.project_id, r.pr, p.repo, p.installation_id from runs r join projects p on p.id = r.project_id where p.source is null and not exists (select 1 from pulls u where u.project_id = r.project_id and u.pr = r.pr) order by r.project_id, r.pr");
    }
    /** The newest runs of one PR, superseded ones included. */
    runsOfPr(projectId, pr, limit = 20) {
        return this.all("select * from runs where project_id = ? and pr = ? order by id desc limit ?", projectId, pr, limit);
    }
    jobOfRun(runId) {
        return this.one("select * from jobs where run_id = ? order by id desc limit 1", runId);
    }
    runByToken(token) {
        return this.one("select * from runs where token = ?", token);
    }
    /** Finished runs of GitHub projects whose screenshots or recording are still kept (lite branches never close), with their project's repo. */
    runsWithMedia() {
        return this.all("select r.*, p.repo, p.installation_id from runs r join projects p on p.id = r.project_id where p.source is null and r.media_cleared is null and r.status in ('done', 'failed', 'cancelled') and r.files != '[]' order by r.id");
    }
    /** The project's PRs merged in [from, to), oldest first, as far as gespann heard. */
    mergedPrs(projectId, from, to) {
        return this.all("select pr, closed, title from pulls where project_id = ? and merged = 1 and closed >= ? and closed < ? order by closed, pr", projectId, from, to);
    }
    /** Runs of the project that ended (with a verdict or without) in [from, to), oldest first. */
    endedRuns(projectId, from, to) {
        return this.all("select * from runs where project_id = ? and status in ('done', 'failed') and finished >= ? and finished < ? order by id", projectId, from, to);
    }
    /** Every run of these PRs, oldest first. */
    runsOfPrs(projectId, prs) {
        if (!prs.length)
            return [];
        return this.all(`select * from runs where project_id = ? and pr in (${prs.map(() => "?").join(", ")}) order by id`, projectId, ...prs);
    }
    /** Projects with a run that ended or a PR merged in [from, to). */
    projectsActiveIn(from, to) {
        return this.all("select project_id from runs where status in ('done', 'failed') and finished >= ? and finished < ? union select project_id from pulls where merged = 1 and closed >= ? and closed < ? order by project_id", from, to, from, to).map((r) => r.project_id);
    }
    /**
     * Whether the repair ran in each run (`repair.stage` in its job's journal) and fixed the copy so the
     * test ran again (`a2.reset`). The orchestrator writes the journal (`job_steps`); without that table, none.
     */
    repairSteps(runIds) {
        const out = new Map();
        if (!runIds.length || !this.one("select 1 from sqlite_master where type = 'table' and name = 'job_steps'"))
            return out;
        const rows = this.all(`select j.run_id, s.key from jobs j join job_steps s on s.job_id = j.id where j.run_id in (${runIds.map(() => "?").join(", ")}) and s.key in ('repair.stage', 'a2.reset')`, ...runIds);
        for (const r of rows) {
            const s = out.get(r.run_id) ?? { tried: false, fixed: false };
            if (r.key === "repair.stage")
                s.tried = true;
            else
                s.fixed = true;
            out.set(r.run_id, s);
        }
        // A second attempt only starts after a repair.
        for (const s of out.values())
            s.tried ||= s.fixed;
        return out;
    }
    /** Notes the week's report of the project as mailed; false when it already was. */
    markReportMailed(projectId, week) {
        return Number(this.sql.prepare("insert or ignore into report_mails (project_id, week, sent) values (?, ?, ?)").run(projectId, week, now()).changes) > 0;
    }
    unmarkReportMailed(projectId, week) {
        this.run("delete from report_mails where project_id = ? and week = ?", projectId, week);
    }
    createRelease(r) {
        return this.run("insert into releases (project_id, token, start_day, end_day, instructions, content, created, updated) values (?, ?, ?, ?, ?, ?, ?, ?)", r.project_id, r.token, r.start_day, r.end_day, r.instructions, r.content, now(), now());
    }
    release(id) {
        return this.one("select * from releases where id = ?", id);
    }
    releaseByToken(token) {
        return this.one("select * from releases where token = ?", token);
    }
    releases(projectId) {
        return this.all("select * from releases where project_id = ? order by id desc", projectId);
    }
    updateRelease(id, fields) {
        const keys = Object.keys(fields);
        if (!keys.length)
            return;
        const values = keys.map((k) => fields[k] ?? null);
        this.run(`update releases set ${keys.map((k) => `${k} = ?`).join(", ")}, updated = ? where id = ?`, ...values, now(), id);
    }
    /** Queues the agent that writes the notes and links it to them in one step, so the orchestrator never takes a job without its notes. */
    enqueueRelease(projectId, releaseId) {
        this.sql.exec("begin immediate");
        try {
            this.updateRelease(releaseId, { job_id: this.enqueue(projectId, "release") });
            this.sql.exec("commit");
        }
        catch (err) {
            this.sql.exec("rollback");
            throw err;
        }
    }
    /** Cancels a job that has not started; a running one ends by itself. */
    cancelJob(id) {
        this.run("update jobs set status = 'cancelled', finished = ? where id = ? and status = 'queued'", now(), id);
    }
    deleteRelease(id) {
        this.run("delete from releases where id = ?", id);
    }
    runs(projectId, limit = 50) {
        return this.all("select * from runs where project_id = ? order by id desc limit ?", projectId, limit);
    }
    updateRun(id, fields) {
        const keys = Object.keys(fields);
        if (!keys.length)
            return;
        const values = keys.map((k) => fields[k] ?? null);
        this.run(`update runs set ${keys.map((k) => `${k} = ?`).join(", ")} where id = ?`, ...values, id);
    }
}
