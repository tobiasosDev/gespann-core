import { SIGN_IN_LIMITS, type SignInLimits } from "./config.ts";
import type { CiDecision } from "./jobs.ts";
import { evidenceFilter } from "./evidence.ts";
import { outputFilter } from "../verify/output.ts";
import { closeTimingWriter, TIMING_SCHEMA, waitPhase } from "./timings.ts";
import type { ProjectRole } from "./roles.ts";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KEY_AGENTS, type KeyAgent } from "./agentkeys.ts";

export type CodexState = "none" | "pending" | "connected" | "failed";
/**
 * Who runs the agent for a user's projects: Codex on their ChatGPT plan, Codex on OpenRouter with their own key,
 * or Claude Code, the Copilot CLI or the Grok CLI with their own key (src/server/agentkeys.ts).
 */
export type AgentProvider = "codex" | "openrouter" | KeyAgent;
export const AGENT_PROVIDERS: readonly AgentProvider[] = ["codex", "openrouter", ...KEY_AGENTS];

/** SQL over `users`: the agent can run, on the provider the user chose. The orchestrator's db.rs has the same. */
export const AGENT_READY =
  "(case agent when 'openrouter' then openrouter_key is not null and openrouter_model is not null when 'claude' then claude_key is not null when 'copilot' then copilot_key is not null when 'grok' then grok_key is not null or grok_auth is not null else codex_state = 'connected' end)";

/** A key agent's connection in Settings, without the key. */
export interface KeyAgentState {
  connected: boolean;
  label: string | null;
  model: string | null;
  /** The device-code sign-in (Copilot, Grok): its state and what the CLI printed so far. */
  login: { state: string; url: string | null; code: string | null; lines: string } | null;
}

/** Agents that sign in with a device code in the orchestrator (`<agent>_login_state`, `<agent>_login`). */
export const SIGN_IN_AGENTS = ["copilot", "grok"] as const;
export type SetupState = "none" | "queued" | "running" | "ready" | "failed";
export type JobKind = "login" | "setup" | "run" | "suggest" | "release";
export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface User {
  id: number;
  /** When the account was deleted; it then holds no name, login or key and goes with its last project (deleteUser). */
  deleted?: string | null;
  github_id: number;
  login: string;
  name: string | null;
  avatar: string | null;
  /** When GitHub last reported this user's repositories (sign-in). */
  repos_synced?: string | null;
  repos_dirty?: string | null;
  repos_outage?: number;
  /** Where gespann sends this user's mail; null until a sign-in brought one or the user confirmed one. */
  email?: string | null;
  /** Who vouched for `email`: `github`, another sign-in's id, or `user` (confirmed by a link in a mail). */
  email_source?: string | null;
  /** An address the user typed and has not confirmed yet. */
  email_pending?: string | null;
}

/** A user's choice for one kind of mail (alerts.ts); missing rows use the kind's default. */
export interface AlertRule {
  category: string;
  on: number;
  after: number;
}

/** How many ended jobs of a project in a row fell into one category, and whether that streak was mailed. */
export interface AlertStreak {
  count: number;
  mailed: number;
}

export const REPO_MAX_AGE = 5 * 60_000;
export const REPO_READ_GRACE = 60 * 60_000;

// Check expiry inside grant queries as well, including callers outside HTTP middleware.
function readableGrants(alias: string) {
  return `${alias}.repos_synced > ? and (${alias}.repos_outage = 1 or ${alias}.repos_synced > ?)`;
}
function readCutoffs() {
  const at = Date.now();
  return [new Date(at - REPO_READ_GRACE).toISOString(), new Date(at - REPO_MAX_AGE).toISOString()];
}

export interface UserRepo {
  role: ProjectRole | null;
  repo_id: number;
  installation_id: number;
  account: string;
  full_name: string;
  private: number | boolean;
  default_branch: string;
}

export interface Project {
  id: number;
  owner_id: number;
  installation_id: number;
  repo: string;
  repo_id: number;
  default_branch: string;
  criteria: string;
  model: string | null;
  /** The project's first sandbox, from before projects had several; `slots` holds them all now. */
  sandbox_id: string | null;
  /** Version of the recipe bundle on the server (DATA_DIR/projects/<id>/recipe.tgz); 0 while there is none. */
  bundle: number;
  codex: CodexState;
  /** JSON {url, code, lines} while a device login waits for the user. */
  codex_login: string | null;
  setup: SetupState;
  setup_error: string | null;
  recipe: string | null;
  /**
   * The saved recipe whose `access` list is approved for stored keys: the key policy when the default
   * branch has no committed `.gespann/verify.yml` (access-policy.ts). The server writes it only
   * for a manager's explicit approval, a setup a manager started on this server while none is approved, or the
   * upgrade that added it. In Lite the worker binds the first setup to its output when it saves the recipe.
   */
  access_recipe: string | null;
  /** Where `access_recipe` came from (AccessOrigin); null while none is approved. */
  access_origin: AccessOrigin | null;
  /** The manager who approved it, or who started the setup whose list counts as approved. */
  access_by: number | null;
  access_at: string | null;
  /**
   * The owner who added the project on a server with the approved key policy, which asks for its first setup:
   * the server records it on that setup's job when it queues it (`autoSetup`), and clears it with any setup it queues.
   */
  setup_request_by: number | null;
  notes: string | null;
  /** Checks Codex proposed on request, until the user takes or dismisses them. */
  suggestion: string | null;
  active: number;
  /** Merge gate on: PRs with the gespann label are held as drafts until they pass. */
  gate: number;
  /** 1: images of the intended result in the PR text or its issues are compared with the copy (references.ts); 0: images are not read. */
  target_images: number;
  /** Project owner’s tracker allow rules as JSON. */
  tracker_policy: string | null;
  /** Exact Jira issues this repository had already tested at the time of the tracker-access upgrade. */
  jira_legacy_scope: string | null;
  /** Screen sizes the tester checks every PR at, preset ids joined with commas (`phone-s,desktop`); empty: the browser's own size. */
  viewports: string;
  /** What the project's sandboxes run on: `linux` (web apps, servers) or `macos` (iOS apps, built with Xcode). */
  platform: Platform;
  /** 1 while the repository is private on GitHub, 0 while it is public, as last seen (a job's live check, a webhook, a sign-in). For display; `admit` reads GitHub. */
  private: number;
  /** Target branches: PRs into these are tested, names joined with commas; empty: any branch; null: the recipe's `trigger.branches` decide. */
  branches: string | null;
  /** Lite (docs/lite.md): the absolute path of the git repository on this machine; null for a GitHub repository. */
  source: string | null;
  /** Building blocks the team chose on the Setup page, JSON `{"postgres":"use","mail":"own"}`; empty: the setup decides (docs/kits.md). */
  kits: string;
  created: string;
  /** When someone deleted the project; null while it exists. A deleted project is gone for users and waits for its jobs to end (deletion.ts). */
  deleted?: string | null;
}

export type Platform = "linux" | "macos";

export type DeletionWorkKind = "project" | "user" | "files" | "job_end" | "wait_check";
/** The server module hook that owes a piece of deletion work (extension.ts). */
export type DeletionHook = "projectDeleted" | "userDeleted" | "jobEnded";
export interface DeletionWork {
  id: number;
  kind: DeletionWorkKind;
  /** The project (project, files, wait_check), user (user) or job (job_end). */
  target: number;
  payload: string;
  /** The hook that must succeed before the work is done; null: the server does it itself. */
  hook: DeletionHook | null;
  created: string;
  tries: number;
  error: string | null;
}
export const PLATFORMS: readonly Platform[] = ["linux", "macos"];

export interface Job {
  id: number;
  project_id: number;
  kind: JobKind;
  status: JobStatus;
  run_id: number | null;
  created: string;
  started: string | null;
  finished: string | null;
  error: string | null;
  log: string;
  /** How often the job went back into the queue because the server stopped while it ran. */
  restarts: number;
  /** When the server running it last said it still does; a stale beat means that server is gone. */
  heartbeat: string | null;
  owner?: string | null;
  /** JSON [[sandboxId, processId], ...]: the background commands it started, stopped when it starts again. */
  procs: string;
  /** Set while a run waits for its PR's other checks: not taken before then. Null: starts as soon as there is room. */
  not_before: string | null;
  /** Why the server module put the job back into the queue until `not_before` (the orchestrator writes it); null while it waits for the PR's other checks. */
  waiting: string | null;
  /** When the server module heard that the job ended; set once, so a job is never billed twice. */
  ended_noted: string | null;
  /**
   * A setup job: the project manager who started it (or added the project, which asks for it), as this server
   * recorded it in the transaction that queued the job. Null for every other setup (anyone else's, an older
   * server's, any doubt): its list only proposes (docs/access.md#who-approves-the-list).
   */
  access_by: number | null;
}

/** One of a project's sandboxes. A job holds one at a time, so parallel jobs never share a checkout. */
export interface Slot {
  id: number;
  project_id: number;
  sandbox_id: string;
  job_id: number | null;
  /** The recipe bundle version this sandbox has; 0 when unknown. */
  bundle: number;
  /** 1: made for one run of a PR from a fork, never reused, deleted when that job ends. */
  fork: number;
}

/**
 * How the approved access list came about: a manager approved it on the Setup page ("manager"), it is the
 * result of a setup a manager started ("first-setup"), or the upgrade that added the policy carried the saved
 * recipe's list over without review ("carried"; "carried-setup" when setup last wrote that recipe,
 * "carried-repair" when a repair on a pull request did).
 */
export type AccessOrigin = "manager" | "first-setup" | "carried" | "carried-setup" | "carried-repair";

export interface Run {
  id: number;
  project_id: number;
  pr: number;
  title: string | null;
  head: string;
  base: string;
  base_ref: string;
  /** 1 when a PR webhook started the test. Existing and explicit tests may run on drafts. */
  automatic: number;
  /** A retarget invalidated this test. Keep the result in run history. */
  obsolete: number;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  outcome: "PASS" | "FAIL" | "BLOCKED" | "SKIP" | null;
  /** JSON check names when CI failed before a test could start. */
  ci_failed: string | null;
  /** JSON: the judged verdict (verdict, problems). */
  verdict: string | null;
  /** Issue keys and titles of external tracker context that reached this run. */
  tracker_context: string | null;
  /** Safe to show on GitHub: how to restore issue goals omitted by tracker access rules. */
  tracker_notice: string | null;
  check_run_id: number | null;
  comment_id: number | null;
  /** Unguessable part of the public proof URLs. */
  token: string;
  files: string;
  created: string;
  started: string | null;
  finished: string | null;
  error: string | null;
  /** JSON: live progress while the run runs (see verify/progress.ts). */
  progress: string | null;
  /** When the screenshots and recording were deleted; null while they are kept. */
  media_cleared: string | null;
  /** Why media was cleared ("superseded" or "closed"); null when kept or from older rows (treated as "closed"). */
  media_cleared_reason?: string | null;
  /**
   * JSON list of the files in conflict when the PR head does not merge onto its base. Such a run is
   * not tested: it has no outcome, and the PR's agent brings the branch up to date.
   */
  conflict: string | null;
  /** 1 when the PR comes from a fork: the run never gets the project's keys for outside services (docs/access.md). */
  fork: number;
  /**
   * "legacy-worker": a worker from before the approved key policy ran it, so the PR's recipe decided its keys
   * (worker-protocol.ts).
   */
  access_mode: string | null;
  /**
   * The target branch's commit the server recorded when it queued the run (GitHub's base of the PR, or the
   * local branch in Lite): the base of the changed files that decide which keys the run gets. Only the server
   * writes it; the worker may test on a newer target tip (`base`), never on one without this commit.
   */
  access_base: string | null;
  /** Lite: the branch this run tests (its `pr` is a stable number per branch); null for a pull request. */
  branch: string | null;
  /** Lite: the calling agent's summary of the change, which the tester reads as the PR text. */
  summary: string | null;
}

/** Release notes of a project (releases.ts); `content` is JSON ReleaseContent. */
export interface Release {
  id: number;
  project_id: number;
  /** Unguessable part of the public URL. */
  token: string;
  /** First day, `YYYY-MM-DD` (UTC). */
  start_day: string;
  /** Last day, included. */
  end_day: string;
  /** What the user asked the agent for (language, audience). */
  instructions: string;
  content: string;
  /** The agent's newest job that writes the text. */
  job_id: number | null;
  /** When the notes went public; null while only the project's users see them. */
  published: string | null;
  created: string;
  updated: string;
}

/** The lite user's `github_id`: GitHub numbers its users from 1, so it never meets a real account. */
export const LITE_GITHUB_ID = 0;

export const MAX_PUBLICATION_ATTEMPTS = 12;

// Also installed by the orchestrator, so either deploy order captures old and new workers' writes.
// The stamp changes on every write even if the worker's own clock repeats a timestamp.
const ORCHESTRATOR_BEATS_SCHEMA = `
create table if not exists orchestrator_beats (
    instance text primary key, value text not null, stamp text not null default (lower(hex(randomblob(16))))
);
create trigger if not exists orchestrator_beat_insert after insert on settings when new.key = 'orchestrator'
begin
    insert into orchestrator_beats (instance, value)
    values (coalesce(json_extract(case when json_valid(new.value) then new.value end, '$.instance'), 'legacy'), new.value)
    on conflict(instance) do update set value = excluded.value, stamp = excluded.stamp;
end;
create trigger if not exists orchestrator_beat_update after update of value on settings when new.key = 'orchestrator'
begin
    insert into orchestrator_beats (instance, value)
    values (coalesce(json_extract(case when json_valid(new.value) then new.value end, '$.instance'), 'legacy'), new.value)
    on conflict(instance) do update set value = excluded.value, stamp = excluded.stamp;
end;
insert or ignore into orchestrator_beats (instance, value)
select coalesce(json_extract(case when json_valid(value) then value end, '$.instance'), 'legacy'), value
from settings where key = 'orchestrator';
`;

export interface OrchestratorBeat {
  instance: string;
  value: string;
  stamp: string;
  latest: number;
}

const SCHEMA = `
create table if not exists settings (key text primary key, value text not null);
create table if not exists github_ci_backoff (
  installation_id integer primary key, retry_at integer not null, failures integer not null);
create table if not exists users (
  id integer primary key, github_id integer unique not null, login text not null,
  name text, avatar text, created text not null);
create table if not exists sign_in_starts (
  user_id integer not null references users(id) on delete cascade, agent text not null, at text not null);
create index if not exists sign_in_starts_user on sign_in_starts(user_id, at);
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
create table if not exists gate_check_writes (
  token text primary key, run_id integer not null references runs(id) on delete cascade,
  check_id integer not null, retry_at integer not null);
create table if not exists gate_release_requests (
  project_id integer primary key references projects(id) on delete cascade,
  token text not null
);
create table if not exists runs (
  id integer primary key, project_id integer not null references projects(id), pr integer not null, title text,
  head text not null, base text not null, base_ref text not null,
  status text not null, outcome text, verdict text, check_run_id integer, comment_id integer,
  token text not null, files text not null default '[]',
  created text not null, started text, finished text, error text, conflict text, fork integer not null default 0);
create index if not exists runs_project on runs(project_id, id);
-- "Needs a look" (attention.ts): each PR's latest run that was not cancelled, and whether anything runs.
-- Partial, so they stay small, and the sidebar's poll does not scan every run of every project.
create index if not exists runs_open on runs(project_id, pr, id) where status != 'cancelled';
create index if not exists runs_active on runs(status) where status in ('queued', 'running');
create table if not exists jobs (
  id integer primary key, project_id integer not null references projects(id), kind text not null,
  status text not null, run_id integer references runs(id),
  created text not null, started text, finished text, error text, log text not null default '');
create index if not exists jobs_status on jobs(status, id);
create table if not exists ci_check_changes (
  repo_id integer not null, head text not null, revision integer not null, primary key (repo_id, head));
create index if not exists jobs_run on jobs(run_id);
-- Legacy servers can still enqueue after startup has repaired their run.
create trigger if not exists ignore_duplicate_run_job before insert on jobs
  when new.kind = 'run' and new.run_id is not null
    and exists (select 1 from jobs where run_id = new.run_id and kind = 'run')
  begin select raise(ignore); end;
create table if not exists run_publications (
  run_id integer primary key references runs(id) on delete cascade,
  tries integer not null default 0, due text not null default '', error text);
-- A finished CI skip's check that still needs its final write, by ID only. Older servers ignore it.
create table if not exists run_check_writes (
  run_id integer primary key references runs(id) on delete cascade,
  check_id integer not null, tries integer not null default 0, due text not null default '', error text);
create table if not exists webhook_deliveries (
  id text primary key, event text not null, body text, run_id integer references runs(id),
  tries integer not null default 0, due text default '', error text, created text not null default '');
create index if not exists webhook_due on webhook_deliveries(due) where due is not null;
create table if not exists pr_run_generations (
  project_id integer not null references projects(id) on delete cascade,
  pr integer not null, generation integer not null,
  primary key (project_id, pr)
);
create table if not exists pr_observed_times (project_id integer not null references projects(id) on delete cascade, pr integer not null, updated_at text not null, primary key (project_id, pr));
create trigger if not exists advance_pr_run_generation after insert on runs begin
  insert into pr_run_generations (project_id, pr, generation) values (new.project_id, new.pr, 1)
  on conflict (project_id, pr) do update set generation = generation + 1;
end;
create table if not exists holds (
  project_id integer not null references projects(id), pr integer not null,
  held integer not null default 0, approved_by text, approved_head text, comment_id integer, updated text not null,
  test_head text, test_by text, access_owner integer, wait_head text, wait_check integer, scan_head text, scan text,
  primary key (project_id, pr));
create table if not exists pulls (
  project_id integer not null references projects(id), pr integer not null,
  closed text not null, merged integer not null default 0,
  primary key (project_id, pr));
create table if not exists sandbox_intervals (
  id integer primary key, job_id integer not null references jobs(id) on delete cascade,
  ready_ms integer not null, elapsed_ms integer
);
create index if not exists sandbox_intervals_job on sandbox_intervals(job_id);
create table if not exists slots (
  id integer primary key, project_id integer not null references projects(id), sandbox_id text not null,
  job_id integer, bundle integer not null default 0, fork integer not null default 0);
-- ratings: from the removed Rate checks page; kept so existing ratings stay.
create table if not exists ratings (
  user_id integer not null references users(id), run_id integer not null references runs(id), item text not null,
  rating text, note text, updated text not null,
  primary key (user_id, run_id, item));
create table if not exists api_tokens (
  id integer primary key, user_id integer not null references users(id), name text not null,
  hash text not null unique, hint text not null, created text not null, last_used text);
create table if not exists oauth_grants (
  hash text primary key, user_id integer not null references users(id) on delete cascade,
  client text not null, name text not null, redirect text not null, challenge text not null, expires integer not null, scope text not null default 'read write');
create index if not exists oauth_grants_expires on oauth_grants(expires);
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
-- What a deletion still owes after its rows are gone (deletion.ts): the server module's cleanup of a project or user,
-- folders under DATA_DIR, job ends the module has not heard, checks to cancel on GitHub. Kept until done; \`hook\` names
-- the server module hook that owes it (null: the server itself). Ids are never reused, so a late answer for one row
-- never removes another.
create table if not exists deletion_work (
  id integer primary key autoincrement, kind text not null, target integer not null, payload text not null, hook text,
  created text not null, tries integer not null default 0, error text, unique (kind, target, payload));
-- Rows a purge kept only because they held their table's highest id (Db.purgeProject): SQLite gives a new row the
-- highest id plus one, also in an older build, so that id is never handed out again. Scrubbed; they go once a newer row exists.
create table if not exists id_holders (tbl text not null, id integer not null, primary key (tbl, id));
`;

/** A key stored for one of a project's outside services: never the key, only its last characters. */
export interface StoredAccess {
  name: string;
  hint: string;
  updated: string;
}

/**
 * Access to the MCP endpoint: a personal token, or an agent's OAuth sign-in (`client` set),
 * whose access token expires and is renewed with a refresh token. Only hashes are stored.
 */
export interface ApiToken {
  id: number;
  name: string;
  /** The last characters, so the user can tell tokens apart. */
  hint: string;
  created: string;
  last_used: string | null;
  /** The OAuth client id, or null for a personal token. */
  client: string | null;
}

/** A write grant also grants read access. */
export type OAuthScope = "read" | "read write";
type OAuthTokens = { access: string; refresh: string; scope: OAuthScope };

/** An OAuth access token lives this long; the agent renews it with its refresh token. */
export const ACCESS_SECONDS = 3600;
/** A refresh token stays valid this long after the last renewal. */
const REFRESH_DAYS = 30;

/** Days a finished webhook delivery's ID and body hash are kept to recognize it again (`pruneWebhooks`). */
export const WEBHOOK_KEEP_DAYS = 30;

const tokenHash = (raw: string) => createHash("sha256").update(raw).digest("hex");
/**
 * `gsr_<sign-in id>_<sign-in secret>_<random>`: the secret stays the same across renewals, so a spent
 * token is told apart from a made-up one.
 */
const refreshToken = (id: number, family: string) => `gsr_${id}_${family}_${randomBytes(24).toString("hex")}`;

/** The merge gate's memory per PR: whether gespann made it a draft, and who released which head. */
export interface Hold {
  project_id: number;
  pr: number;
  held: number;
  approved_by: string | null;
  approved_head: string | null;
  /** gespann's one comment on this PR. */
  comment_id: number | null;
  /** A fork PR's head a maintainer let gespann test with `/gespann test`, and who; a new push needs a new one. */
  test_head: string | null;
  test_by: string | null;
  /** Project owner who explicitly authorized this test head’s access policy. */
  access_owner: number | null;
  /** The head whose gespann check says it waits for a maintainer (or why forks are not tested), and that check. */
  wait_head: string | null;
  wait_check: number | null;
  /** The fork head gespann scanned before a maintainer's `/gespann test`, and the scan as JSON (scan.ts). */
  scan_head: string | null;
  scan: string | null;
  /** The target branch of the last retarget handled by the webhook. */
  target_branch: string | null;
}

type HoldFields = "held" | "approved_by" | "approved_head" | "comment_id" | "test_head" | "test_by" | "access_owner" | "wait_head" | "wait_check" | "scan_head" | "scan";

export const now = () => new Date().toISOString();

/** A job of the user's projects that holds a sandbox right now. */
export interface RunningBox {
  job_id: number;
  kind: JobKind;
  project_id: number;
  repo: string;
  pr: number | null;
  sandbox_id: string | null;
  started: string;
}

/** Sandbox time of a user's projects: seconds per UTC day of the month, the month, and all time. */
export interface BoxTime {
  month: string;
  days: { day: string; seconds: number }[];
  monthSeconds: number;
  totalSeconds: number;
  jobs: number;
}

const filterLog = outputFilter();

export class Db {
  readonly sql: DatabaseSync;

  evidenceSeed?: string;
  openEvidenceSecret?: (sealed: string) => string;
  evidence(run: number) { return evidenceFilter(this, run, this.openEvidenceSecret); }
  readonly path: string;
  constructor(path: string, options: { exclusive?: boolean } = {}) {
    this.path = path;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.sql = new DatabaseSync(path);
    try {
      if (options.exclusive) this.sql.exec("pragma locking_mode = exclusive");
      this.sql.exec("pragma busy_timeout = 5000; pragma journal_mode = wal; pragma foreign_keys = on;");
      // Both the server and orchestrator acquire the write lock before reading the schema.
      this.sql.exec("begin immediate");
      this.migrate();
      this.sql.exec("commit");
    } catch (err) {
      // Closing rolls back any uncommitted schema changes and backfills.
      this.sql.close();
      throw err;
    }
  }

  /** Stop the timing writer before closing the main connection used by in-flight work. */
  async close(): Promise<void> {
    try {
      const stopping = closeTimingWriter(this);
      if (stopping) await stopping;
    } finally {
      if (this.sql.isOpen) this.sql.close();
    }
  }

  private migrate(): void {
    this.sql.exec(SCHEMA);
    this.sql.exec(ORCHESTRATOR_BEATS_SCHEMA);
    if (!this.sql.prepare("select 1 from pragma_table_info('oauth_grants') where name = 'scope'").get()) {
      this.sql.exec("alter table oauth_grants add column scope text not null default 'read write'");
    }
    this.sql.exec(TIMING_SCHEMA);
    const columns = this.all<{ name: string }>("pragma table_info(webhook_deliveries)");
    if (!columns.some((column) => column.name === "created")) {
      this.sql.exec("alter table webhook_deliveries add column created text not null default ''");
      // Give existing delivery IDs a full dedupe window after upgrading.
      this.run("update webhook_deliveries set created = ?, body = case when due is null then null else body end", now());
    }
    this.sql.exec(`create trigger if not exists stamp_webhook_created after insert on webhook_deliveries
      when new.created = ''
      begin
        update webhook_deliveries set created = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where id = new.id;
      end;
      create index if not exists webhook_retention on webhook_deliveries(created) where due is null`);
    if (!columns.some((column) => column.name === "body_hash")) this.sql.exec("alter table webhook_deliveries add column body_hash text");
    this.sql.exec("create unique index if not exists webhook_body_hash on webhook_deliveries(body_hash) where body_hash is not null");
    const role = this.sql.prepare("select dflt_value from pragma_table_info('user_repos') where name = 'role'").get();
    if (!role) this.sql.exec("alter table user_repos add column role text");
    else if (role.dflt_value === "'read'") {
      // The earlier default made old grants indistinguishable from confirmed readers.
      this.sql.exec(`alter table user_repos rename column role to old_role;
        alter table user_repos add column role text;
        update user_repos set role = old_role where old_role in ('run','manage');
        alter table user_repos drop column old_role`);
    }
    // Columns added after the first deploy.
    const cols = new Set((this.sql.prepare("pragma table_info(users)").all() as { name: string }[]).map((c) => c.name));
    for (const [name, def] of [
      ["codex_state", "text not null default 'none'"],
      ["codex_login", "text"],
      ["codex_login_request", "text"],
      ["codex_auth", "text"],
      ["codex_account", "text"],
      ["codex_model", "text"],
      ["repos_synced", "text"],
      ["repos_dirty", "text"],
      ["repos_outage", "integer not null default 0"],
      ["max_jobs", "integer"],
      ["job_cap", "integer"],
      ["job_priority", "integer"],
      ["agent", "text not null default 'codex'"],
      ["openrouter_key", "text"],
      ["openrouter_label", "text"],
      ["openrouter_model", "text"],
      ["openrouter_context", "integer"],
      ...KEY_AGENTS.flatMap((a) => [[`${a}_key`, "text"], [`${a}_label`, "text"], [`${a}_model`, "text"]] as const),
      ...SIGN_IN_AGENTS.flatMap((a) => [[`${a}_login_state`, "text"], [`${a}_login`, "text"], [`${a}_login_request`, "text"]] as const),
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
    ] as const) {
      if (!cols.has(name)) this.sql.exec(`alter table users add column ${name} ${def}`);
    }
    const pcols = new Set((this.sql.prepare("pragma table_info(projects)").all() as { name: string }[]).map((c) => c.name));
    if (!pcols.has("suggestion")) this.sql.exec("alter table projects add column suggestion text");
    if (!pcols.has("bundle")) this.sql.exec("alter table projects add column bundle integer not null default 0");
    if (!pcols.has("source")) this.sql.exec("alter table projects add column source text");
    if (!pcols.has("viewports")) this.sql.exec("alter table projects add column viewports text not null default ''");
    if (!pcols.has("platform")) this.sql.exec("alter table projects add column platform text not null default 'linux'");
    // Existing projects start private: stored repository lists may be old. The next job's live check, sign-in or webhook sets the real value.
    if (!pcols.has("private")) this.sql.exec("alter table projects add column private integer not null default 1");
    if (!pcols.has("branches")) this.sql.exec("alter table projects add column branches text");
    // Which manager started a setup (Job.access_by).
    const setupCols = new Set((this.sql.prepare("pragma table_info(jobs)").all() as { name: string }[]).map((c) => c.name));
    if (!setupCols.has("access_by")) this.sql.exec("alter table jobs add column access_by integer");
    if (!pcols.has("access_recipe")) {
      this.sql.exec("alter table projects add column access_recipe text");
      this.sql.exec("alter table projects add column access_origin text");
      this.sql.exec("alter table projects add column access_by integer");
      this.sql.exec("alter table projects add column access_at text");
      this.carryAccessOver();
    }
    if (!pcols.has("setup_request_by")) this.sql.exec("alter table projects add column setup_request_by integer");
    // Any first recipe write consumes Lite's one-time setup request, including an older worker's.
    // Only the current setup writer can bind its own bytes to that request in the same transaction.
    this.sql.exec(`create trigger if not exists consume_lite_setup after update of recipe on projects
      when new.source is not null and new.setup_request_by is not null and new.recipe is not null
      begin update projects set setup_request_by = null where id = new.id; end`);
    if (!pcols.has("gate")) {
      // New projects start with the gate off; projects from before the setting keep the gate they had.
      this.sql.exec("alter table projects add column gate integer not null default 0");
      this.sql.exec("update projects set gate = 1");
    }
    if (!pcols.has("target_images")) this.sql.exec("alter table projects add column target_images integer not null default 1");
    if (!pcols.has("tracker_policy")) this.sql.exec("alter table projects add column tracker_policy text");
    if (!pcols.has("kits")) this.sql.exec("alter table projects add column kits text not null default ''");
    // Set when someone deleted the project (deletion.ts): it is gone for users at once, its rows and files go once its jobs ended.
    if (!pcols.has("deleted")) this.sql.exec("alter table projects add column deleted text");
    if (!cols.has("deleted")) this.sql.exec("alter table users add column deleted text");
    this.sql.exec(`create trigger if not exists no_jobs_for_deleted_projects before insert on jobs
      when exists (select 1 from projects where id = new.project_id and deleted is not null)
      begin select raise(abort, 'the project was deleted'); end;
      create trigger if not exists no_runs_for_deleted_projects before insert on runs
      when exists (select 1 from projects where id = new.project_id and deleted is not null)
      begin select raise(abort, 'the project was deleted'); end`);
    // A deleted account stays empty: a GitHub token refresh, a key check or a repository sync that was still running
    // when it was deleted writes nothing back (signin.ts, agentkeys.ts, the orchestrator's sign-ins).
    this.sql.exec(`create trigger if not exists deleted_users_stay_empty before update on users
      when old.deleted is not null begin select raise(ignore); end;`);
    for (const table of ["sessions", "api_tokens", "oauth_grants", "sign_in_starts", "identities", "user_repos", "alert_rules", "ratings"]) {
      this.sql.exec(`create trigger if not exists ${table}_need_a_live_user before insert on ${table}
        when not exists (select 1 from users where id = new.user_id and deleted is null) begin select raise(ignore); end;`);
    }
    const tcols = new Set((this.sql.prepare("pragma table_info(api_tokens)").all() as { name: string }[]).map((c) => c.name));
    for (const [name, def] of [
      ["client", "text"],
      ["refresh_hash", "text"],
      ["expires", "text"],
      ["family", "text"],
      // 1: made after agents could set gespann up, so its person agreed to that; older sign-ins and tokens only read and rerun.
      ["setup", "integer not null default 0"],
      // A null scope keeps the permissions of personal tokens and OAuth grants issued before scopes.
      ["oauth_scope", "text"],
    ] as const) {
      if (!tcols.has(name)) this.sql.exec(`alter table api_tokens add column ${name} ${def}`);
    }
    this.sql.exec("create unique index if not exists api_tokens_refresh on api_tokens(refresh_hash)");
    const rcols = new Set((this.sql.prepare("pragma table_info(runs)").all() as { name: string }[]).map((c) => c.name));
    if (!rcols.has("tracker_context")) this.sql.exec("alter table runs add column tracker_context text");
    if (!rcols.has("tracker_notice")) this.sql.exec("alter table runs add column tracker_notice text");
    if (!rcols.has("ci_failed")) this.sql.exec("alter table runs add column ci_failed text");
    if (!rcols.has("progress")) this.sql.exec("alter table runs add column progress text");
    if (!rcols.has("media_cleared")) this.sql.exec("alter table runs add column media_cleared text");
    if (!rcols.has("media_cleared_reason")) this.sql.exec("alter table runs add column media_cleared_reason text");
    if (!rcols.has("conflict")) this.sql.exec("alter table runs add column conflict text");
    if (!rcols.has("automatic")) this.sql.exec("alter table runs add column automatic integer not null default 0");
    if (!rcols.has("obsolete")) this.sql.exec("alter table runs add column obsolete integer not null default 0");
    if (!rcols.has("fork")) this.sql.exec("alter table runs add column fork integer not null default 0");
    if (!rcols.has("access_mode")) this.sql.exec("alter table runs add column access_mode text");
    if (!rcols.has("access_base")) this.sql.exec("alter table runs add column access_base text");
    if (!pcols.has("jira_legacy_scope")) this.migrateJiraScope();
    const scols = new Set((this.sql.prepare("pragma table_info(slots)").all() as { name: string }[]).map((c) => c.name));
    if (!scols.has("fork")) this.sql.exec("alter table slots add column fork integer not null default 0");
    const ucols = new Set((this.sql.prepare("pragma table_info(pulls)").all() as { name: string }[]).map((c) => c.name));
    if (!ucols.has("title")) this.sql.exec("alter table pulls add column title text");
    if (!ucols.has("merged_head")) this.sql.exec("alter table pulls add column merged_head text");
    if (!ucols.has("merged_base_ref")) this.sql.exec("alter table pulls add column merged_base_ref text");
    if (!rcols.has("branch")) this.sql.exec("alter table runs add column branch text");
    if (!rcols.has("summary")) this.sql.exec("alter table runs add column summary text");
    const pubCols = this.all<{ name: string }>("pragma table_info(run_publications)");
    if (!pubCols.some((c) => c.name === "revision")) this.sql.exec("alter table run_publications add column revision integer not null default 0");
    // Both the Rust worker and the web process write terminal states. The publication intent
    // commits in the same SQLite transaction as the verdict, even if the worker dies before HTTP.
    // Replace the existing trigger atomically so older databases get the new retry behavior.
    this.sql.exec(`
      drop trigger if exists publish_final_run;
      create trigger publish_final_run after update of status on runs
      when old.status != new.status and new.status in ('done', 'failed', 'cancelled')
        and new.branch is null
      begin
        insert into run_publications (run_id, revision) values (new.id, 1)
          on conflict(run_id) do update set
            revision = revision + 1,
            tries = case when due = '9999' then 0 else tries end,
            error = case when due = '9999' then null else error end,
            due = case when due = '9999' then '' else due end;
      end`);
    // A CI skip's check gets its own check-only write, queued in the transaction that ends the run, whoever ends it:
    // the server for an older worker, or the worker under its job lease. A stale worker changes no run, so queues nothing.
    this.sql.exec(`
      drop trigger if exists queue_ci_skip_check;
      create trigger queue_ci_skip_check after update of status on runs
      when old.status != new.status and new.status = 'done' and new.outcome = 'SKIP' and new.verdict is null
        and new.branch is null and new.check_run_id is not null
        and (new.error glob 'the PR''s other checks failed first*' or new.error glob 'could not read the PR''s other checks*')
      begin
        insert into run_check_writes (run_id, check_id) values (new.id, new.check_run_id) on conflict do nothing;
      end`);
    const hcols = new Set((this.sql.prepare("pragma table_info(holds)").all() as { name: string }[]).map((c) => c.name));
    if (!hcols.has("target_branch")) this.sql.exec("alter table holds add column target_branch text");
    if (!hcols.has("comment_id")) this.sql.exec("alter table holds add column comment_id integer");
    for (const [name, def] of [
      ["test_head", "text"],
      ["test_by", "text"],
      ["access_owner", "integer"],
      ["wait_head", "text"],
      ["wait_check", "integer"],
      ["scan_head", "text"],
      ["scan", "text"],
    ] as const) {
      if (!hcols.has(name)) this.sql.exec(`alter table holds add column ${name} ${def}`);
    }
    this.hashSessions();
    const jcols = new Set((this.sql.prepare("pragma table_info(jobs)").all() as { name: string }[]).map((c) => c.name));
    for (const [name, def] of [
      ["restarts", "integer not null default 0"],
      ["heartbeat", "text"],
      ["procs", "text not null default '[]'"],
      ["not_before", "text"],
      ["ended_noted", "text"],
      ["waiting", "text"],
      ["waiting_priority", "integer"],
    ] as const) {
      if (!jcols.has(name)) this.sql.exec(`alter table jobs add column ${name} ${def}`);
    }
  }

  private migrateJiraScope(): void {
    this.sql.exec("alter table projects add column jira_legacy_scope text");
    const histories = this.all<{ id: number; site: string; goal: string }>(
      `select p.id, u.jira_url as site, goal.value as goal
       from projects p join users u on u.id = p.owner_id join runs r on r.project_id = p.id
       join json_each(case when json_valid(r.verdict) then r.verdict else '{}' end, '$.verdict.goals') goal
       where p.source is null and p.tracker_policy is null and u.jira_url is not null and u.jira_token is not null
         and r.created >= ? and r.status = 'done' and r.fork = 0 and r.tracker_context is null and goal.type = 'object'`,
      new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString(),
    );
    const scopes = new Map<number, { site: string; projects: Set<string> }>();
    for (const { id, site, goal } of histories) {
      const { issue, url } = JSON.parse(goal) as { issue?: unknown; url?: unknown };
      const key = typeof issue === "string" ? issue.trim().toUpperCase() : "";
      const project = /^([A-Z][A-Z0-9]{0,9})-\d{1,7}$/.exec(key)?.[1];
      if (!project || url !== `${site}/browse/${key}`) continue;
      const scope = scopes.get(id) ?? { site, projects: new Set<string>() };
      scope.projects.add(project);
      scopes.set(id, scope);
    }
    for (const [id, { site, projects }] of scopes) {
      this.updateProject(id, { jira_legacy_scope: JSON.stringify({ site, projects: [...projects].sort() }) });
    }
  }

  codex(userId: number): { codex_state: CodexState; codex_login: string | null; codex_account: string | null; codex_model: string | null } | undefined {
    return this.one("select codex_state, codex_login, codex_account, codex_model from users where id = ?", userId);
  }

  setCodex(userId: number, fields: Partial<{ codex_state: CodexState; codex_login: string | null; codex_login_request: string | null; codex_auth: string | null; codex_account: string | null; codex_model: string | null }>): void {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    this.run(`update users set ${keys.map((k) => `${k} = ?`).join(", ")} where id = ?`, ...keys.map((k) => (fields as Record<string, string | null>)[k] ?? null), userId);
  }

  /** The user's agent provider and their connections, without the keys. */
  agent(userId: number): ({ agent: AgentProvider; openrouter: boolean; openrouter_label: string | null; openrouter_model: string | null; openrouter_context: number | null; ready: boolean } & Record<KeyAgent, KeyAgentState>) | undefined {
    const keyCols = [
      ...KEY_AGENTS.map((a) => `${a}_key is not null as ${a}_has, ${a}_label, ${a}_model`),
      ...SIGN_IN_AGENTS.map((a) => `${a}_login_state, ${a}_login`),
      "grok_auth is not null as grok_signed_in",
    ].join(", ");
    const r = this.one<Record<string, string | number | null>>(
      `select agent, openrouter_key is not null as has_key, openrouter_label, openrouter_model, openrouter_context, ${keyCols}, ${AGENT_READY} as ready from users where id = ?`,
      userId,
    );
    if (!r) return undefined;
    const s = (k: string) => (typeof r[k] === "string" ? (r[k] as string) : null);
    const login = (a: KeyAgent): KeyAgentState["login"] => {
      const state = s(`${a}_login_state`);
      if (!state) return null;
      let progress = { url: null, code: null, lines: "" };
      try {
        progress = { ...progress, ...JSON.parse(s(`${a}_login`) ?? "{}") };
      } catch {
        // A half-written progress: the state alone.
      }
      return { state, ...progress };
    };
    const keyed = Object.fromEntries(
      KEY_AGENTS.map((a) => [a, { connected: !!r[`${a}_has`] || (a === "grok" && !!r.grok_signed_in && s("grok_login_state") !== "failed"), label: s(`${a}_label`), model: s(`${a}_model`), login: login(a) }]),
    ) as Record<KeyAgent, KeyAgentState>;
    const agent = AGENT_PROVIDERS.find((p) => p === r.agent) ?? "codex";
    return { agent, openrouter: !!r.has_key, openrouter_label: s("openrouter_label"), openrouter_model: s("openrouter_model"), openrouter_context: typeof r.openrouter_context === "number" ? r.openrouter_context : null, ready: !!r.ready, ...keyed };
  }

  setAgent(userId: number, fields: Partial<{ agent: AgentProvider; openrouter_key: string | null; openrouter_label: string | null; openrouter_model: string | null; openrouter_context: number | null }>): void {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    this.run(`update users set ${keys.map((k) => `${k} = ?`).join(", ")} where id = ?`, ...keys.map((k) => (fields as Record<string, string | number | null>)[k] ?? null), userId);
  }

  /** Sets a key agent's sealed key, its label or its model. */
  setKeyAgent(userId: number, agent: KeyAgent, fields: Partial<{ key: string | null; label: string | null; model: string | null; login_state: string | null; login: string | null; login_request: string | null; auth: string | null }>): void {
    const keys = Object.keys(fields) as (keyof typeof fields)[];
    if (!keys.length) return;
    this.run(`update users set ${keys.map((k) => `${agent}_${k} = ?`).join(", ")} where id = ?`, ...keys.map((k) => fields[k] ?? null), userId);
  }

  /** Atomically start a device sign-in, or leave the same request waiting for its code. */
  /**
   * Asks the orchestrator for a device-code sign-in. One already waiting keeps its sign-in and counts nothing.
   * A new one counts against `limits` across agents; over a limit nothing starts, and the answer says when the
   * oldest start in that window leaves it (`retryAt`, ISO time).
   */
  requestDeviceLogin(userId: number, agent: "codex" | (typeof SIGN_IN_AGENTS)[number], limits: SignInLimits = SIGN_IN_LIMITS): { ok: true } | { ok: false; window: "hour" | "day"; limit: number; retryAt: string } {
    const state = agent === "codex" ? "codex_state" : `${agent}_login_state`;
    return this.write(() => {
      const waiting = this.one(`select 1 from users where id = ? and ${state} is 'pending' and ${agent}_login_request is not null`, userId);
      if (waiting) return { ok: true as const };
      const at = Date.now();
      for (const [window, limit, ms] of [["hour", limits.hour, 3_600_000], ["day", limits.day, 86_400_000]] as const) {
        if (limit <= 0) continue;
        // The limit-th newest start in the window: once it is older than the window, one more may start.
        const nth = this.one<{ at: string }>("select at from sign_in_starts where user_id = ? and at > ? order by at desc limit 1 offset ?", userId, new Date(at - ms).toISOString(), limit - 1);
        if (nth) return { ok: false as const, window, limit, retryAt: new Date(Date.parse(nth.at) + ms).toISOString() };
      }
      this.run(
        `update users set ${state} = 'pending', ${agent}_login = null, ${agent}_login_request = ?
         where id = ? and (${state} is not 'pending' or ${agent}_login_request is null)`,
        randomBytes(16).toString("hex"),
        userId,
      );
      this.run("delete from sign_in_starts where user_id = ? and at < ?", userId, new Date(at - 86_400_000).toISOString());
      this.run("insert into sign_in_starts (user_id, agent, at) values (?, ?, ?)", userId, agent, new Date(at).toISOString());
      return { ok: true as const };
    });
  }

  /** The agent of the user's projects can run: Codex connected, or an OpenRouter key and model. */
  agentReady(userId: number): boolean {
    return this.agent(userId)?.ready ?? false;
  }

  /** The user's Linear API key, sealed (linear.ts), and its workspace as JSON {name, urlKey}. */
  linear(userId: number): { linear_key: string | null; linear_workspace: string | null } | undefined {
    return this.one("select linear_key, linear_workspace from users where id = ?", userId);
  }

  setLinear(userId: number, key: string | null, workspace: string | null): void {
    this.run("update users set linear_key = ?, linear_workspace = ? where id = ?", key, workspace, userId);
  }

  /** The user's Jira: base URL, user (empty for a personal access token), the token sealed, and the site as JSON (jira.ts JiraSite). */
  jira(userId: number): { jira_url: string | null; jira_user: string | null; jira_token: string | null; jira_site: string | null } | undefined {
    return this.one("select jira_url, jira_user, jira_token, jira_site from users where id = ?", userId);
  }

  setJira(userId: number, j: { url: string; user: string; token: string; site: string } | null): void {
    this.run("update users set jira_url = ?, jira_user = ?, jira_token = ?, jira_site = ? where id = ?", j?.url ?? null, j?.user ?? null, j?.token ?? null, j?.site ?? null, userId);
  }

  private one<T>(q: string, ...p: (string | number | null)[]): T | undefined {
    return this.sql.prepare(q).get(...p) as T | undefined;
  }

  private all<T>(q: string, ...p: (string | number | null)[]): T[] {
    return this.sql.prepare(q).all(...p) as T[];
  }

  private run(q: string, ...p: (string | number | null)[]): number {
    return Number(this.sql.prepare(q).run(...p).lastInsertRowid);
  }

  /** The gespann user of a GitHub account, e.g. a comment's signed sender; undefined without an account. */
  userByGithubId(githubId: number): User | undefined {
    return this.one<User>("select * from users where github_id = ?", githubId);
  }

  setting(key: string): string | undefined {
    return this.one<{ value: string }>("select value from settings where key = ?", key)?.value;
  }

  setSetting(key: string, value: string): void {
    this.run("insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value", key, value);
  }

  orchestratorBeats(): OrchestratorBeat[] {
    return this.all<OrchestratorBeat>(`select beat.instance, beat.value, beat.stamp, coalesce(beat.value = settings.value, 0) as latest
      from orchestrator_beats beat left join settings on settings.key = 'orchestrator'`);
  }

  forgetOrchestratorBeat({ instance, stamp }: OrchestratorBeat): void {
    // A publish or a change to the legacy mirror may have raced the server's last look.
    this.run(`delete from orchestrator_beats where instance = ? and stamp = ?
      and not exists (select 1 from settings where key = 'orchestrator' and value = orchestrator_beats.value)`, instance, stamp);
  }

  ciRetryAt(installationId: number): number {
    return this.one<{ retry_at: number }>("select retry_at from github_ci_backoff where installation_id = ?", installationId)?.retry_at ?? 0;
  }

  /** Keep the latest cooldown even when responses arrive at different server processes. */
  deferCiReads(installationId: number, now: number, advertised: number, throttled: boolean): number {
    this.sql.exec("begin immediate");
    try {
      const prior = this.one<{ retry_at: number; failures: number }>("select retry_at, failures from github_ci_backoff where installation_id = ?", installationId);
      const failures = throttled ? (prior?.failures ?? 0) + (prior && prior.retry_at > now ? 0 : 1) : 0;
      const until = throttled && advertised <= now ? now + 60_000 * 2 ** Math.min(Math.max(0, failures - 1), 4) : advertised;
      const latest = Math.max(prior?.retry_at ?? 0, until);
      if (throttled || until > (prior?.retry_at ?? 0)) {
        this.run(
          "insert into github_ci_backoff (installation_id, retry_at, failures) values (?, ?, ?) on conflict(installation_id) do update set retry_at = excluded.retry_at, failures = excluded.failures",
          installationId, latest, failures,
        );
      }
      this.sql.exec("commit");
      return latest;
    } catch (err) {
      this.sql.exec("rollback");
      throw err;
    }
  }

  clearExpiredCiBackoff(installationId: number, now: number): void {
    this.run("delete from github_ci_backoff where installation_id = ? and retry_at <= ?", installationId, now);
  }

  upsertUser(u: Omit<User, "id">): User {
    this.run(
      "insert into users (github_id, login, name, avatar, created) values (?, ?, ?, ?, ?) on conflict(github_id) do update set login = excluded.login, name = excluded.name, avatar = excluded.avatar",
      u.github_id,
      u.login,
      u.name,
      u.avatar,
      now(),
    );
    return this.one<User>("select * from users where github_id = ?", u.github_id) as User;
  }

  /** Follows a renamed GitHub account; false when the account was deleted or belongs to another GitHub user. */
  updateProfile(userId: number, githubId: number, u: { login: string; name: string | null; avatar: string | null }): boolean {
    return Number(this.sql.prepare("update users set login = ?, name = ?, avatar = ? where id = ? and github_id = ? and deleted is null")
      .run(u.login, u.name, u.avatar, userId, githubId).changes) > 0;
  }

  /**
   * An address a sign-in vouches for (GitHub's verified primary address, or another sign-in's). It
   * fills an empty address and follows changes at the same source, but never replaces one the user
   * chose themselves or another source gave.
   */
  offerEmail(userId: number, email: string, source: string): void {
    this.run("update users set email = ?, email_source = ? where id = ? and (email is null or email_source = ?)", email, source, userId, source);
  }

  /** An address the user typed; it counts once they open the link mailed to it (`confirmEmail`). */
  setPendingEmail(userId: number, email: string | null): void {
    this.run("update users set email_pending = ? where id = ?", email, userId);
  }

  /** The link in the confirmation mail was opened: false when the user has since typed another address. */
  confirmEmail(userId: number, email: string): boolean {
    return Number(this.sql.prepare("update users set email = ?, email_source = 'user', email_pending = null where id = ? and email_pending = ?").run(email, userId, email).changes) > 0;
  }

  alertRules(userId: number): AlertRule[] {
    return this.all<AlertRule>('select category, "on", after from alert_rules where user_id = ?', userId);
  }

  setAlertRule(userId: number, r: AlertRule): void {
    this.run('insert into alert_rules (user_id, category, "on", after) values (?, ?, ?, ?) on conflict(user_id, category) do update set "on" = excluded."on", after = excluded.after', userId, r.category, r.on, r.after);
  }

  /** One more job of the project in this category; the streak as it is now. */
  bumpStreak(projectId: number, category: string): AlertStreak {
    return this.one<AlertStreak>(
      "insert into alert_streaks (project_id, category, count) values (?, ?, 1) on conflict(project_id, category) do update set count = count + 1 returning count, mailed",
      projectId, category,
    )!;
  }

  /** A job of the project ended outside these categories: their streaks start over. */
  endStreaks(projectId: number, categories: string[]): void {
    for (const c of categories) this.run("delete from alert_streaks where project_id = ? and category = ?", projectId, c);
  }

  /** The keys stored for a project's outside services (docs/access.md), without the keys. */
  accessKeys(projectId: number): StoredAccess[] {
    return this.all<StoredAccess>("select name, hint, updated from project_access where project_id = ? order by name", projectId);
  }

  /** Stores a sealed key for one outside service; replaces the one before. */
  setAccessKey(projectId: number, name: string, sealed: string, hint: string): void {
    this.run("insert into project_access (project_id, name, sealed, hint, updated) values (?, ?, ?, ?, ?) on conflict(project_id, name) do update set sealed = excluded.sealed, hint = excluded.hint, updated = excluded.updated", projectId, name, sealed, hint, now());
  }

  /** Forgets one key; true when there was one. */
  deleteAccessKey(projectId: number, name: string): boolean {
    return this.run("delete from project_access where project_id = ? and name = ?", projectId, name) > 0;
  }

  /** Claims the mail with the negated job id, distinct from the old mailed flag (1). */
  claimStreakMail(projectId: number, category: string, jobId: number, threshold: number): boolean {
    const claim = this.sql.prepare("update alert_streaks set mailed = ? where project_id = ? and category = ? and mailed = 0 and count >= ?");
    return Number(claim.run(-jobId, projectId, category, threshold).changes) > 0;
  }

  releaseStreakMail(projectId: number, category: string, jobId: number): void {
    this.run("update alert_streaks set mailed = 0 where project_id = ? and category = ? and mailed = ?", projectId, category, -jobId);
  }

  /** Sessions are stored only as `sha256:` of the cookie's value; the cookie itself never touches the disk. */
  private sessionId(token: string): string {
    return `sha256:${tokenHash(token)}`;
  }

  /**
   * Rewrites sessions stored in plain text (before every instance hashed them) to their hash, at every start, so
   * the browsers holding them stay signed in. `session_hashes` tells a server from before this change, still
   * running during a rolling upgrade, to hash new sessions too.
   */
  private hashSessions(): void {
    const plain = this.all<{ id: string }>("select id from sessions where id not like 'sha256:%'");
    const rename = this.sql.prepare("update or ignore sessions set id = ? where id = ?");
    for (const { id } of plain) rename.run(`sha256:${tokenHash(id)}`, id);
    if (plain.length) this.run("delete from sessions where id not like 'sha256:%'");
    if (this.setting("session_hashes") !== "1") this.setSetting("session_hashes", "1");
  }

  createSession(id: string, userId: number, days = 7): void {
    this.run("insert into sessions (id, user_id, created, expires) values (?, ?, ?, ?)", this.sessionId(id), userId, now(), new Date(Date.now() + days * 86_400_000).toISOString());
  }

  user(id: number): User | undefined {
    return this.one<User>("select * from users where id = ?", id);
  }

  sessionUser(id: string): User | undefined {
    return this.one<User>("select u.* from sessions s join users u on u.id = s.user_id where s.id = ? and s.expires > ?", this.sessionId(id), now());
  }

  deleteSession(id: string): void {
    this.run("delete from sessions where id = ?", this.sessionId(id));
  }

  /** The user a module's sign-in (provider, subject) is linked to. */
  identityUser(provider: string, subject: string): User | undefined {
    return this.one<User>("select u.* from identities i join users u on u.id = i.user_id where i.provider = ? and i.subject = ?", provider, subject);
  }

  /** First link wins, including when two GitHub callbacks complete concurrently. */
  linkIdentity(provider: string, subject: string, userId: number, email: string | null): boolean {
    return Number(this.sql.prepare(
      "insert into identities (provider, subject, user_id, email, created) values (?, ?, ?, ?, ?) on conflict(provider, subject) do update set email = excluded.email where identities.user_id = excluded.user_id",
    ).run(provider, subject, userId, email, now()).changes) > 0;
  }

  /** The user's GitHub token, sealed for repository access checks. */
  githubToken(userId: number): string | null {
    return this.one<{ github_token: string | null }>("select github_token from users where id = ?", userId)?.github_token ?? null;
  }

  setGithubToken(userId: number, sealed: string | null): void {
    this.run("update users set github_token = ? where id = ?", sealed, userId);
  }

  /** Replaces the GitHub token only if it is still `from`; false when another sign-in changed it. */
  swapGithubToken(userId: number, from: string, to: string | null): boolean {
    return Number(this.sql.prepare("update users set github_token = ? where id = ? and github_token = ?").run(to, userId, from).changes) > 0;
  }

  /** Atomically replace the complete grant list after a successful GitHub read. */
  setRepos(userId: number, list: UserRepo[], snapshot?: { revision?: string; previous?: string | null; dirty?: string | null; started: number }): void {
    this.sql.exec("begin immediate");
    try {
      const user = this.user(userId);
      if (snapshot && (snapshot.dirty !== user?.repos_dirty || snapshot.revision !== this.setting("access_revision") || snapshot.previous !== user?.repos_synced || Date.now() - snapshot.started >= REPO_MAX_AGE)) {
        throw new Error("Repository access changed during the check. Try again.");
      }
      this.run("delete from user_repos where user_id = ?", userId);
      this.run("update users set repos_synced = ?, repos_dirty = null, repos_outage = 0 where id = ?", snapshot ? new Date(snapshot.started).toISOString() : now(), userId);
      for (const r of list) {
        this.run(
          "insert or replace into user_repos (user_id, repo_id, installation_id, account, full_name, private, default_branch, role) values (?, ?, ?, ?, ?, ?, ?, ?)",
          userId,
          r.repo_id,
          r.installation_id,
          r.account,
          r.full_name,
          r.private ? 1 : 0,
          r.default_branch,
          r.role ?? null,
        );
        this.reconcileRepo(r);
      }
      this.sql.exec("commit");
    } catch (err) {
      this.sql.exec("rollback");
      throw err;
    }
  }

  invalidateAccess(): void {
    this.setSetting("access_revision", randomBytes(16).toString("hex"));
  }

  /** The deletion and refresh marker must become visible together, including to other server processes. */
  removeMember(githubId: number, scope?: { repoId?: number; installation?: number; account?: string }): void {
    const user = this.one<User>("select * from users where github_id = ?", githubId);
    if (!user) return;
    this.sql.exec("begin immediate");
    try {
      this.run("update users set repos_dirty = ? where id = ?", randomBytes(16).toString("hex"), user.id);
      this.run("delete from user_repos where user_id = ? and (? is null or repo_id = ?) and (? is null or installation_id = ?) and (? is null or account = ? collate nocase)",
        user.id, scope?.repoId ?? null, scope?.repoId ?? null, scope?.installation ?? null, scope?.installation ?? null, scope?.account ?? null, scope?.account ?? null);
      this.sql.exec("commit");
    } catch (err) {
      this.sql.exec("rollback");
      throw err;
    }
  }

  privatizeRepo(repoId: number): void {
    this.sql.exec("begin immediate");
    try {
      this.invalidateAccess();
      this.run("update users set repos_dirty = ? where id in (select user_id from user_repos where repo_id = ?)", randomBytes(16).toString("hex"), repoId);
      this.run("delete from user_repos where repo_id = ?", repoId);
      this.sql.exec("commit");
    } catch (err) {
      this.sql.exec("rollback");
      throw err;
    }
  }

  revokeUserAccess(githubId: number): void {
    this.removeMember(githubId);
    this.run("delete from sessions where user_id = (select id from users where github_id = ?)", githubId);
    this.run("delete from api_tokens where user_id = (select id from users where github_id = ?)", githubId);
    this.run("update users set github_token = null, repos_synced = null where github_id = ?", githubId);
  }

  /** GitHub identified the repository by id. Its old name may already belong to another repo. */
  reconcileRepo(r: Pick<UserRepo, "repo_id" | "installation_id" | "full_name" | "default_branch" | "private">): void {
    const displaced = this.one<Project>("select * from projects where source is null and repo = ? and repo_id != ?", r.full_name, r.repo_id);
    if (displaced) {
      this.run("delete from user_repos where repo_id = ?", displaced.repo_id);
      this.updateProject(displaced.id, { repo: `[disconnected ${displaced.repo_id}]`, installation_id: 0, private: 1 });
    }
    this.run("delete from user_repos where repo_id = ? and installation_id != ?", r.repo_id, r.installation_id);
    this.run("update projects set installation_id = ?, repo = ?, default_branch = ?, private = ? where repo_id = ? and source is null",
      r.installation_id, r.full_name, r.default_branch, r.private ? 1 : 0, r.repo_id);
  }

  disconnectInstallation(installation: number, repoId: number | null): void {
    this.invalidateAccess();
    this.run("delete from user_repos where installation_id = ? and (? is null or repo_id = ?)", installation, repoId, repoId);
    this.run("update projects set installation_id = 0, private = 1 where installation_id = ? and (? is null or repo_id = ?)", installation, repoId, repoId);
  }

  /** The repository's visibility as a webhook reported it: a repository can switch between public and private. */
  setRepoPrivate(repoId: number, isPrivate: boolean): void {
    this.run("update projects set private = ? where repo_id = ?", isPrivate ? 1 : 0, repoId);
    this.run("update user_repos set private = ? where repo_id = ?", isPrivate ? 1 : 0, repoId);
  }

  repos(userId: number): UserRepo[] {
    return this.all<UserRepo>(`select repo_id, installation_id, account, full_name, private, default_branch, role from user_repos where user_id = ? and exists (select 1 from users u where u.id = user_id and ${readableGrants("u")}) order by account, full_name`, userId, ...readCutoffs());
  }

  /** Candidates for an independent GitHub check. These may already have expired. */
  grantCandidates(userId: number) {
    return this.all<Pick<UserRepo, "repo_id" | "installation_id">>("select repo_id, installation_id from user_repos where user_id = ?", userId);
  }

  unknownGrant(userId: number, repoId: number): UserRepo | undefined {
    return this.one<UserRepo>("select * from user_repos where user_id = ? and repo_id = ? and role is null", userId, repoId);
  }

  cacheGrant(userId: number, repo: UserRepo, role: ProjectRole | null): void {
    const where = "where user_id = ? and repo_id = ? and installation_id = ? and full_name = ? and role is null";
    const keys = [userId, repo.repo_id, repo.installation_id, repo.full_name] as const;
    if (role === null) this.run("delete from user_repos " + where, ...keys);
    else this.run("update user_repos set role = ? " + where, role, ...keys);
  }

  /** The one user of a lite instance (login `local`), created when missing. */
  liteUser(): User {
    const found = this.one<User>("select * from users where github_id = ?", LITE_GITHUB_ID);
    return found ?? this.upsertUser({ github_id: LITE_GITHUB_ID, login: "local", name: "Local", avatar: null });
  }

  /**
   * Projects the user can see: those whose repository the user has access to on GitHub, and the
   * user's own lite projects (a local repository has no GitHub access list).
   */
  projects(userId: number): Project[] {
    return this.all<Project>(
      `select p.* from projects p where p.deleted is null and ((p.source is not null and p.owner_id = ?) or (p.source is null and exists (select 1 from user_repos r join users u on u.id = r.user_id where r.repo_id = p.repo_id and r.user_id = ? and ${readableGrants("u")}))) order by p.repo`,
      userId,
      userId,
      ...readCutoffs(),
    );
  }

  allProjects(): Project[] {
    return this.all<Project>("select * from projects where deleted is null order by id");
  }

  project(id: number): Project | undefined {
    return this.one<Project>("select * from projects where id = ?", id);
  }

  /** The GitHub project of this repository; lite projects all have repo_id 0 and never match. */
  projectByRepoId(repoId: number): Project | undefined {
    return this.one<Project>("select * from projects where repo_id = ? and source is null and deleted is null", repoId);
  }

  canSee(userId: number, p: Project): boolean {
    return this.projectRole(userId, p) !== null;
  }

  projectRole(userId: number, p: Project): ProjectRole | null {
    if (p.deleted) return null;
    if (p.source !== null) return p.owner_id === userId ? "manage" : null;
    const grant = this.one<{ role: ProjectRole | null }>(`select role from user_repos r join users u on u.id = r.user_id where user_id = ? and repo_id = ? and ${readableGrants("u")}`, userId, p.repo_id, ...readCutoffs());
    if (!grant) return null;
    return p.owner_id === userId ? "manage" : (grant.role ?? "read");
  }

  /** The lite project of the git repository at this path. */
  projectBySource(source: string): Project | undefined {
    return this.one<Project>("select * from projects where source = ? and deleted is null", source);
  }

  /**
   * A lite project for the repository at `source`: `local/<folder>`, with `-2`, `-3` … when another
   * project has that name already (`repo` is unique), and the base branch as its default branch.
   */
  createLiteProject(p: { owner_id: number; source: string; name: string; default_branch: string }): number {
    const base = `local/${p.name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "repo"}`;
    let repo = base;
    for (let n = 2; this.one("select 1 from projects where repo = ?", repo); n++) repo = `${base}-${n}`;
    return this.run(
      "insert into projects (owner_id, installation_id, repo, repo_id, default_branch, source, created, setup_request_by) values (?, 0, ?, 0, ?, ?, ?, ?)",
      p.owner_id,
      repo,
      p.default_branch,
      p.source,
      now(),
      p.owner_id,
    );
  }

  /**
   * The `pr` number of a lite branch: the one its earlier runs have, else one more than the
   * project's highest, so every branch keeps its own number like a pull request.
   */
  prForBranch(projectId: number, branch: string): number {
    const known = this.one<{ pr: number }>("select pr from runs where project_id = ? and branch = ? order by id desc limit 1", projectId, branch);
    return known?.pr ?? (this.one<{ n: number | null }>("select max(pr) n from runs where project_id = ?", projectId)?.n ?? 0) + 1;
  }

  /** `private` defaults to true: a project counts as private until GitHub says the repository is public. */
  createProject(p: { owner_id: number; installation_id: number; repo: string; repo_id: number; default_branch: string; private?: boolean }): number {
    return this.run(
      "insert into projects (owner_id, installation_id, repo, repo_id, default_branch, private, created) values (?, ?, ?, ?, ?, ?, ?)",
      p.owner_id,
      p.installation_id,
      p.repo,
      p.repo_id,
      p.default_branch,
      p.private === false ? 0 : 1,
      now(),
    );
  }

  /** A gate-off setting and its GitHub reconciliation must survive a restart together. */
  setProjectGate(id: number, gate: boolean): void {
    this.sql.exec("begin immediate");
    try {
      this.updateProject(id, { gate: gate ? 1 : 0 });
      this.run("update pr_run_generations set generation = generation + 1 where project_id = ?", id);
      if (gate) this.run("delete from gate_release_requests where project_id = ?", id);
      else this.requestGateRelease(id);
      this.sql.exec("commit");
    } catch (err) {
      this.sql.exec("rollback");
      throw err;
    }
  }

  // Each outstanding PATCH owns a row. Another server completing a newer PATCH cannot
  // acknowledge this one. If its sender dies, the next sweep can repair the same check.
  startGateCheckWrite(runId: number, checkId: number): string {
    const token = randomBytes(16).toString("hex");
    this.run("insert into gate_check_writes values (?, ?, ?, ?)", token, runId, checkId, Date.now() + 60_000);
    return token;
  }

  finishGateCheckWrite(token: string): void {
    this.run("delete from gate_check_writes where token = ?", token);
  }

  retryGateCheckWrite(token: string, runId: number, checkId: number): void {
    this.run("insert into gate_check_writes values (?, ?, ?, 0) on conflict(token) do update set retry_at = 0", token, runId, checkId);
  }

  dueGateCheckWrites(projectId?: number): { token: string; run_id: number; check_id: number }[] {
    return this.all(`select w.* from gate_check_writes w join runs r on r.id = w.run_id
      where retry_at <= ? and (? is null or r.project_id = ?) order by retry_at, token`, Date.now(), projectId ?? null, projectId ?? null);
  }

  requestGateRelease(id: number): void {
    this.run("insert into gate_release_requests (project_id, token) values (?, ?) on conflict (project_id) do update set token = excluded.token", id, randomBytes(16).toString("hex"));
  }

  gateReleaseRequests(projectId?: number): { project_id: number; token: string }[] {
    return projectId === undefined
      ? this.all("select project_id, token from gate_release_requests order by project_id")
      : this.all("select project_id, token from gate_release_requests where project_id = ?", projectId);
  }

  finishGateRelease(projectId: number, token: string): void {
    this.run("delete from gate_release_requests where project_id = ? and token = ?", projectId, token);
  }

  updateProject(id: number, fields: Partial<Omit<Project, "id">>): void {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    const values = keys.map((k) => (fields as Record<string, string | number | null>)[k] ?? null);
    this.run(`update projects set ${keys.map((k) => `${k} = ?`).join(", ")} where id = ?`, ...values, id);
  }

  /** Queues the one-time setup for projects that never had one: it needs nothing from the user but a ready agent. */
  autoSetup(ownerId: number): void {
    if (!this.agentReady(ownerId) || !(Date.parse(this.user(ownerId)?.repos_synced ?? "") > Date.now() - REPO_MAX_AGE)) return;
    // Lite projects prepare their environment in their first run (no separate setup job).
    for (const p of this.projects(ownerId)) {
      if (p.owner_id !== ownerId || p.setup !== "none" || p.source) continue;
      // The owner who added the project on this server asked for its first setup: recorded on that job, and only
      // when no setup of the project was ever queued before (an older server may have queued one, recording nothing).
      this.write(() => {
        const first = !this.one("select 1 from jobs where project_id = ? and kind = 'setup'", p.id);
        this.queueSetup(p.id, first && p.setup_request_by === p.owner_id ? p.owner_id : null);
      });
    }
  }

  /** Queues a setup, recording the manager who asked for it (Job.access_by); clears the project's request. */
  private queueSetup(projectId: number, manager: number | null): number {
    this.run("update projects set setup = 'queued', setup_error = null, setup_request_by = null where id = ?", projectId);
    const job = this.enqueue(projectId, "setup");
    if (manager !== null) this.run("update jobs set access_by = ? where id = ?", manager, job);
    return job;
  }

  enqueue(projectId: number, kind: JobKind, runId: number | null = null): number {
    const id = this.run("insert into jobs (project_id, kind, status, run_id, created) values (?, ?, 'queued', ?, ?)", projectId, kind, runId, now());
    if (kind === "run" && runId !== null) return this.one<{ id: number }>("select id from jobs where run_id = ? and kind = 'run' order by id limit 1", runId)?.id ?? id;
    return id;
  }

  /** How many jobs of the user's projects may run at once; null leaves it to the sandbox host. */
  maxJobs(userId: number): number | null {
    return this.one<{ max_jobs: number | null }>("select max_jobs from users where id = ?", userId)?.max_jobs ?? null;
  }

  setMaxJobs(userId: number, max: number | null): void {
    this.run("update users set max_jobs = ? where id = ?", max, userId);
  }

  /**
   * Writes the server module's cap and priority per user (`users.job_cap`, `users.job_priority`), which the
   * orchestrator reads when it picks the next job.
   */
  publishJobCaps(cap: (owner: { id: number; login: string }) => number | null, priority: (owner: { id: number; login: string }) => number = () => 0): void {
    for (const u of this.all<{ id: number; login: string; job_cap: number | null; job_priority: number | null }>("select id, login, job_cap, job_priority from users")) {
      const c = cap(u);
      if (c !== u.job_cap) this.run("update users set job_cap = ? where id = ?", c, u.id);
      const p = priority(u) || null;
      if (p !== u.job_priority) this.run("update users set job_priority = ? where id = ?", p, u.id);
    }
    // An owner whose priority rose since the server module set a wait (a plan bought) need not sit it out; CI waits keep theirs.
    this.run(
      `update jobs set not_before = null where status = 'queued' and waiting is not null and not_before is not null
         and coalesce(waiting_priority, 0) < coalesce((select u.job_priority from users u join projects p on p.owner_id = u.id where p.id = jobs.project_id), 0)`,
    );
  }

  /** The user's jobs that hold a sandbox now, oldest first. */
  runningBoxes(userId: number): RunningBox[] {
    return this.all<RunningBox>(
      `select j.id as job_id, j.kind, j.project_id, p.repo, r.pr, (select s.sandbox_id from slots s where s.job_id = j.id order by s.id limit 1) as sandbox_id, j.started
         from jobs j join projects p on p.id = j.project_id left join runs r on r.id = j.run_id
        where p.owner_id = ? and (p.source is not null or exists (select 1 from user_repos r where r.user_id = p.owner_id and r.repo_id = p.repo_id)) and j.status = 'running' and j.started is not null order by j.started, j.id`,
      userId,
    );
  }

  /** Jobs of the user's projects that wait for a free sandbox, and runs that wait for their PR's other checks first. */
  queuedJobs(userId: number): { sandbox: number; checks: number } {
    const r = this.one<{ sandbox: number | null; checks: number | null }>(
      "select sum(j.not_before is null or j.waiting is not null) as sandbox, sum(j.not_before is not null and j.waiting is null) as checks from jobs j join projects p on p.id = j.project_id where p.owner_id = ? and j.status = 'queued'",
      userId,
    );
    return { sandbox: r?.sandbox ?? 0, checks: r?.checks ?? 0 };
  }

  /**
   * How long the user's projects held sandboxes: from a job's start to its end, a running job up to
   * `at`. A job counts on the UTC day and month it started. The basis for billing by sandbox time.
   */
  boxTime(userId: number, at = new Date()): BoxTime {
    const month = at.toISOString().slice(0, 7);
    const end = at.toISOString();
    const secs = `max(0, (julianday(min(coalesce(j.finished, ?), ?)) - julianday(j.started)) * 86400)`;
    const rows = this.all<{ day: string; seconds: number; jobs: number }>(
      `select substr(j.started, 1, 10) as day, sum(${secs}) as seconds, count(*) as jobs
         from jobs j join projects p on p.id = j.project_id
        where p.owner_id = ? and j.started is not null and substr(j.started, 1, 7) = ? group by day order by day`,
      end,
      end,
      userId,
      month,
    );
    const total = this.one<{ seconds: number | null }>(`select sum(${secs}) as seconds from jobs j join projects p on p.id = j.project_id where p.owner_id = ? and j.started is not null`, end, end, userId);
    const [y, m] = month.split("-").map(Number) as [number, number];
    const length = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const byDay = new Map(rows.map((r) => [r.day, r.seconds]));
    const days = Array.from({ length }, (_, i) => {
      const day = `${month}-${String(i + 1).padStart(2, "0")}`;
      return { day, seconds: Math.round(byDay.get(day) ?? 0) };
    });
    return { month, days, monthSeconds: days.reduce((a, d) => a + d.seconds, 0), totalSeconds: Math.round(total?.seconds ?? 0), jobs: rows.reduce((a, r) => a + r.jobs, 0) };
  }

  slots(projectId: number): Slot[] {
    return this.all<Slot>("select * from slots where project_id = ? order by id", projectId);
  }

  job(id: number): Job | undefined {
    return this.one<Job>("select * from jobs where id = ?", id);
  }

  /**
   * A manager's approval on the Setup page (docs/access.md#who-approves-the-list): the saved recipe's
   * proposed list (`list` "proposed"), or the approved list as it stands ("approved", e.g. one carried over
   * at the upgrade). Only while the recipe text is the one the page showed; false when it changed meanwhile.
   */
  approveAccess(projectId: number, list: "proposed" | "approved", recipe: string, userId: number): boolean {
    const sql = list === "proposed"
      ? "update projects set access_recipe = recipe, access_origin = 'manager', access_by = ?, access_at = ? where id = ? and recipe = ?"
      : "update projects set access_origin = 'manager', access_by = ?, access_at = ? where id = ? and access_recipe = ?";
    return Number(this.sql.prepare(sql).run(userId, now(), projectId, recipe).changes) > 0;
  }

  /**
   * A person starts a setup explicitly (the Setup page, `prepare_project`). `manager`: the project manager who
   * did, recorded on the job in the transaction that queues it; null for anyone else, whose setup only proposes.
   * A setup that already ended is settled before, so this one never takes its place.
   */
  startSetup(projectId: number, manager: number | null): number {
    return this.write(() => {
      this.settleFirstSetup(projectId);
      return this.queueSetup(projectId, manager);
    });
  }

  /** The setup jobs whose list will count as approved when they end (`settleFirstSetup`), while none is approved. */
  private approvingSetups(p: Project): Job[] {
    return this.all<Job>("select * from jobs where project_id = ? and kind = 'setup' and access_by = ? order by id", p.id, p.owner_id);
  }

  /** A setup a manager started is queued or running while no list is approved (the Setup page says so). */
  firstSetupPending(projectId: number): boolean {
    const p = this.project(projectId);
    if (!p || p.source || p.access_recipe !== null || p.access_origin !== null) return false;
    return this.approvingSetups(p).some((j) => j.status === "queued" || j.status === "running");
  }

  /** The recipe a current worker saved with this setup job, in the transaction that saved the project's (journal step `saved-recipe`). */
  private savedRecipe(jobId: number): string | null {
    if (!this.one("select 1 from sqlite_master where type = 'table' and name = 'job_steps'")) return null;
    const step = this.one<{ result: string }>("select result from job_steps where job_id = ? and key = 'saved-recipe'", jobId);
    const recipe = step ? (JSON.parse(step.result) as unknown) : null;
    return typeof recipe === "string" ? recipe : null;
  }

  /**
   * A setup's list becomes the approved one in exactly one case (docs/access.md#who-approves-the-list): no list
   * is approved yet, this server recorded on the job that a project manager started it (`queueSetup`), and the
   * worker that ran it is current: it saved the recipe with the job (`savedRecipe`), so the server knows exactly
   * which recipe that setup produced, whatever wrote the project's recipe since. Every other setup (an older
   * worker, a setup nobody with that role started, any repair) only proposes: the Setup page asks a manager to
   * approve it. Called when a setup ends, before a new one is queued, and before every key decision. Lite: the
   * only user's first saved recipe counts as approved by them. Idempotent; true when it approved a list now.
   */
  settleFirstSetup(projectId: number): boolean {
    return this.write(() => {
      const p = this.project(projectId);
      if (!p || p.access_recipe !== null || p.access_origin !== null) return false;
      // Lite records its first setup in the worker transaction that saves it.
      if (p.source) return false;
      for (const job of this.approvingSetups(p)) {
        const recipe = job.status === "done" && job.finished ? this.savedRecipe(job.id) : null;
        if (recipe === null) continue;
        this.run(
          "update projects set access_recipe = ?, access_origin = 'first-setup', access_by = ?, access_at = ? where id = ? and access_recipe is null and access_origin is null",
          recipe, job.access_by, now(), projectId,
        );
        return true;
      }
      return false;
    });
  }

  /**
   * The upgrade that added the approved key policy: each project keeps its saved recipe's list, which was in
   * force until then, marked as not reviewed. What last wrote that recipe is told by the jobs: a setup, or a
   * run whose repair kept its fixed recipe for the project (a label only). A project without a saved recipe gets
   * none: whatever setup ends later only proposes.
   */
  private carryAccessOver(): void {
    const projects = this.all<{ id: number }>("select id from projects where recipe is not null");
    for (const p of projects) {
      const last = this.one<{ kind: string; log: string }>(
        `select kind, log from jobs where project_id = ? and status = 'done' and finished is not null
           and (kind = 'setup' or (kind = 'run' and (log like '%is kept for the project%' or log like '%preparing the environment again before the test%')))
         order by finished desc, id desc limit 1`,
        p.id,
      );
      const origin = !last ? "carried" : last.kind === "run" && last.log.includes("is kept for the project") ? "carried-repair" : "carried-setup";
      this.run("update projects set access_recipe = recipe, access_origin = ?, access_at = ? where id = ?", origin, now(), p.id);
    }
  }

  /**
   * Moves the project to another platform and resets what belonged to the old one (setup, recipe, its
   * sandbox), unless a job of it is queued or running. In one statement, so no job starts in between.
   */
  switchPlatform(projectId: number, platform: Platform): boolean {
    const r = this.sql
      .prepare(
        `update projects set platform = ?, setup = 'none', setup_error = null, recipe = null, notes = null, bundle = 0, sandbox_id = null
         where id = ? and not exists (select 1 from jobs where project_id = ? and status in ('queued', 'running'))`,
      )
      .run(platform, projectId, projectId);
    return Number(r.changes) > 0;
  }

  /** The project's newest job of one kind. */
  lastJob(projectId: number, kind: JobKind): Job | undefined {
    return this.one<Job>("select * from jobs where project_id = ? and kind = ? order by id desc limit 1", projectId, kind);
  }

  jobs(projectId: number, limit = 20): Job[] {
    return this.all<Job>("select * from jobs where project_id = ? order by id desc limit ?", projectId, limit);
  }


  /** Runs of the project that wait in the queue for their PR's other checks (CI), not for a sandbox. */
  runsWaitingForChecks(projectId: number): Set<number> {
    return new Set(this.all<{ run_id: number }>("select run_id from jobs where project_id = ? and status = 'queued' and run_id is not null and not_before is not null and waiting is null", projectId).map((j) => j.run_id));
  }

  ownsCiJob(job: Job): boolean {
    const current = this.job(job.id);
    return !!current && current.status === "running" && current.run_id === job.run_id
      && current.started === job.started && current.restarts === job.restarts && current.owner === job.owner;
  }

  /** The previous worker expects the server to apply decisions under its original claim. */
  applyLegacyCi(job: Job, step: Exclude<CiDecision, { kind: "go" }>): boolean {
    return this.write(() => {
      if (!this.ownsCiJob(job) || job.run_id === null) return false;
      const run = this.run_(job.run_id);
      if (step.kind === "skip" && run?.status === "done" && (run.outcome === "SKIP" || run.outcome === "BLOCKED")) return true;
      if (run?.status !== "queued") return false;
      if (step.kind === "wait") {
        if (!this.job(job.id)?.log.trimEnd().split("\n").at(-1)?.endsWith(step.line)) this.appendLog(job.id, step.line);
        this.run("update jobs set status = 'queued', started = null, heartbeat = null, not_before = ?, waiting = null where id = ?",
          new Date(Date.now() + step.ms).toISOString(), job.id);
      } else {
        this.updateRun(run.id, { status: "done", outcome: step.blocked ? "BLOCKED" : "SKIP", error: step.reason, ci_failed: step.failed ? JSON.stringify(step.failed) : null, finished: now() });
        this.appendLog(job.id, `${step.blocked ? "blocked" : "skipped"}: ${step.reason}`);
      }
      return true;
    });
  }

  ciRevision(repoId: number, head: string): number {
    return this.one<{ revision: number }>("select revision from ci_check_changes where repo_id = ? and head = ?", repoId, head)?.revision ?? 0;
  }

  /** Invalidate readiness and in-flight CI reads, and wake waits when a check settles. */
  changedChecks(repoId: number, head: string, settled: boolean): void {
    const at = now();
    const headRuns = "select r.id from runs r join projects p on p.id = r.project_id where p.repo_id = ? and r.head = ? and r.status = 'queued'";
    this.sql.exec("begin immediate");
    try {
      this.run(
        `insert into ci_check_changes (repo_id, head, revision)
         select ?, ?, 1 where exists (select 1 from jobs where kind = 'run' and status in ('queued', 'running') and run_id in (${headRuns}))
         on conflict (repo_id, head) do update set revision = revision + 1`,
        repoId, head, repoId, head,
      );
      if (settled) this.run(
        `update jobs set not_before = ? where kind = 'run' and status = 'queued' and waiting is null and not_before > ?
           and run_id in (${headRuns})`,
        at, at, repoId, head,
      );
      this.sql.exec("commit");
    } catch (err) {
      this.sql.exec("rollback");
      throw err;
    }
  }

  /** Marks the job's end as told to the server module; false when it already was. */
  noteEnded(id: number): boolean {
    return Number(this.sql.prepare("update jobs set ended_noted = ? where id = ? and ended_noted is null").run(now(), id).changes) > 0;
  }

  appendLog(id: number, line: string): void {
    const run = this.one<{ run_id: number | null }>("select run_id from jobs where id=?", id)?.run_id;
    const filter = run ? this.evidence(run) : filterLog;
    this.run("update jobs set log = substr(log || ?, -200000) where id = ?", `${now().slice(11, 19)} ${filter(line)}\n`, id);
  }

  private write<T>(fn: () => T): T {
    if (this.sql.isTransaction) return fn();
    this.sql.exec("begin immediate");
    try {
      const result = fn();
      this.sql.exec("commit");
      return result;
    } catch (err) {
      this.sql.exec("rollback");
      throw err;
    }
  }

  /**
   * Stores a signed delivery under its ID and the SHA-256 of its raw body. Returns the delivery ID that holds
   * this body: `id` itself (new, or GitHub redelivering it), or an earlier delivery's ID when the same signed
   * body comes again under another delivery ID, which is then not processed again. Deliveries gespann queues
   * itself (no `bodyHash`) dedupe on their ID alone.
   */
  storeWebhook(id: string, event: string, body: string, bodyHash: string | null = null): string {
    return this.write(() => {
      this.run("insert into webhook_deliveries (id, event, body, body_hash) values (?, ?, ?, ?) on conflict do nothing", id, event, body, bodyHash);
      if (bodyHash === null) return id;
      return this.one<{ id: string }>("select id from webhook_deliveries where body_hash = ?", bodyHash)?.id ?? id;
    });
  }

  dueWebhooks(): string[] {
    return this.all<{ id: string }>("select id from webhook_deliveries where due <= ? order by due limit 20", now()).map((row) => row.id);
  }

  takeWebhook(id: string): { event: string; body: string; tries: number; run_id: number | null } | undefined {
    return this.one("update webhook_deliveries set tries = tries + 1, due = ? where id = ? and due <= ? returning event, body, tries, run_id", new Date(Date.now() + 120_000).toISOString(), id, now());
  }

  finishWebhook(id: string, tries: number): void {
    this.run("update webhook_deliveries set body = null, due = null, error = null where id = ? and tries = ?", id, tries);
  }

  retryWebhook(id: string, tries: number, error: string): boolean {
    const delay = Math.min(600_000, 5000 * 2 ** Math.min(tries - 1, 7));
    const retry = tries < 12;
    const row = this.one(`update webhook_deliveries set due = ?, error = ?, body = case when ? then body else null end
      where id = ? and tries = ? and due is not null returning id`,
    retry ? new Date(Date.now() + delay).toISOString() : null, error.slice(0, 400), Number(retry), id, tries);
    return !retry && !!row;
  }

  /** Forgets finished deliveries after `WEBHOOK_KEEP_DAYS`; an event older than that is refused by its own time instead. */
  pruneWebhooks(): void {
    const cutoff = new Date(Date.now() - WEBHOOK_KEEP_DAYS * 24 * 60 * 60_000).toISOString();
    this.run("delete from webhook_deliveries where due is null and created < ?", cutoff);
  }

  /** The run, worker job, supersession and check intent commit together. */
  queueRun(input: Omit<Parameters<Db["createRun"]>[0], "pr" | "branch"> & ({ pr: number; branch?: null } | { branch: string }), delivery?: string, validate?: () => void): { run: Run; joined: boolean; superseded: Run[] } {
    return this.write(() => {
      const r = { ...input, pr: "pr" in input ? input.pr : this.prForBranch(input.project_id, input.branch) };
      const delivered = delivery ? this.one<Run>("select r.* from webhook_deliveries w join runs r on r.id = w.run_id where w.id = ?", delivery) : undefined;
      if (delivered) return { run: delivered, joined: true, superseded: [] };
      validate?.();
      const live = this.liveRunForHead(r.project_id, r.pr, r.head);
      if (live?.base_ref === r.base_ref) {
        if (!r.automatic && live.automatic) this.updateRun(live.id, { automatic: 0 });
        if (delivery) this.run("update webhook_deliveries set run_id = ? where id = ?", live.id, delivery);
        return { run: live, joined: true, superseded: [] };
      }
      const superseded = this.cancelRuns(r.project_id, r.pr, "superseded by a newer push", true);
      const id = this.createRun(r);
      this.enqueue(r.project_id, "run", id);
      if (delivery) this.run("update webhook_deliveries set run_id = ? where id = ?", id, delivery);
      if (!r.branch) {
        const hold = this.hold(r.project_id, r.pr);
        if (hold?.wait_head === r.head && hold.wait_check) {
          this.updateRun(id, { check_run_id: hold.wait_check });
          this.setHold(r.project_id, r.pr, { wait_head: null, wait_check: null });
        }
        this.run("insert into run_publications (run_id) values (?)", id);
      }
      return { run: this.run_(id) as Run, joined: false, superseded };
    });
  }

  /** Restore queued rows left by versions that stored the run and job separately. */
  recoverRunQueue(): void {
    this.write(() => {
      // The old server may still be finishing its check POST during a rolling upgrade.
      this.sql.exec(`insert into run_publications (run_id, tries, due)
        select r.id, 1, strftime('%Y-%m-%dT%H:%M:%fZ', r.created, '+120 seconds')
        from runs r join projects p on p.id = r.project_id
        where r.status = 'queued' and p.source is null and r.check_run_id is null
          and not exists (select 1 from jobs where run_id = r.id)
        on conflict do nothing`);
      this.run(`insert into jobs (project_id, run_id, kind, status, created)
        select project_id, id, 'run', 'queued', created from runs r
        where status = 'queued' and not exists (select 1 from jobs where run_id = r.id)`);
    });
  }

  dueRunPublications(): number[] {
    return this.all<{ run_id: number }>("select run_id from run_publications where due <= ? order by due, run_id limit 20", now()).map((row) => row.run_id);
  }

  hasPendingRunPublication(id: number): boolean {
    return !!this.one("select 1 from run_publications where run_id = ?", id);
  }

  rearmRunPublication(id: number, tries: number): void {
    this.run("update run_publications set due = '' where run_id = ? and tries = ?", id, tries);
  }

  takeRunPublication(id: number): { tries: number; revision: number } | undefined {
    const at = now();
    this.run("update run_publications set due = '9999', error = ? where run_id = ? and tries >= ? and due <= ?",
      `GitHub publication stopped after ${MAX_PUBLICATION_ATTEMPTS} attempts. Rerun the test to try again.`, id, MAX_PUBLICATION_ATTEMPTS, at);
    return this.one("update run_publications set tries = tries + 1, due = ? where run_id = ? and due <= ? and not exists (select 1 from gate_check_writes where run_id = run_publications.run_id) returning tries, revision", new Date(Date.now() + 120_000).toISOString(), id, at);
  }

  ownsRunPublication(id: number, tries: number): boolean {
    return !!this.one("select 1 from run_publications where run_id = ? and tries = ? and due != '9999' and due > ?", id, tries, now());
  }

  setPublicationCheck(id: number, tries: number, previous: number | null, checkId: number | null): void {
    this.run(`update runs set check_run_id = ? where id = ? and check_run_id is ?
      and exists (select 1 from run_publications where run_id = ? and tries = ? and due != '9999' and due > ?)`,
    checkId, id, previous, id, tries, now());
  }

  canCreateRunCheck(run: Run): boolean {
    return !!this.one(`select 1 from runs where id = ? and status != 'cancelled'
      and not exists (select 1 from runs newer where newer.project_id = ? and newer.pr = ? and newer.head = ? and newer.id > ?)`,
    run.id, run.project_id, run.pr, run.head, run.id);
  }

  finishRunPublication(id: number, attempt: { tries: number; revision: number }): void {
    this.write(() => {
      this.run("delete from run_publications where run_id = ? and tries = ? and revision = ? and due != '9999' and due > ?", id, attempt.tries, attempt.revision, now());
      // A terminal transition happened while this attempt was publishing a queued check.
      this.run("update run_publications set due = '' where run_id = ? and tries = ? and revision != ? and due != '9999' and due > ?", id, attempt.tries, attempt.revision, now());
    });
  }

  /** Publishes a finished run's check again; a holder of the older publication no longer owns it. */
  republishRun(id: number): void {
    this.run(`insert into run_publications (run_id, revision) values (?, 1) on conflict(run_id) do update set
      revision = revision + 1, tries = tries + 1, due = case when due = '9999' then due else '' end`, id);
  }

  /** Writes a finished CI skip's check again soon, e.g. after a late progress write reopened it. */
  queueCheckWrite(id: number, checkId: number): void {
    this.run("insert into run_check_writes (run_id, check_id) values (?, ?) on conflict do update set due = '', tries = tries + 1", id, checkId);
  }

  hasCheckWrite(id: number): boolean {
    return !!this.one("select 1 from run_check_writes where run_id = ?", id);
  }

  /** The check no longer shows the skip (e.g. it was neutralized as obsolete): nothing left to write. */
  dropCheckWrite(id: number): void {
    this.run("delete from run_check_writes where run_id = ?", id);
  }

  dueCheckWrites(): number[] {
    return this.all<{ run_id: number }>("select run_id from run_check_writes where due <= ? order by due, run_id limit 20", now()).map((row) => row.run_id);
  }

  takeCheckWrite(id: number): { tries: number; check_id: number } | undefined {
    return this.one("update run_check_writes set tries = tries + 1, due = ? where run_id = ? and due <= ? returning tries, check_id", new Date(Date.now() + 120_000).toISOString(), id, now());
  }

  ownsCheckWrite(id: number, tries: number): boolean {
    return !!this.one("select 1 from run_check_writes where run_id = ? and tries = ?", id, tries);
  }

  finishCheckWrite(id: number, tries: number): void {
    this.run("delete from run_check_writes where run_id = ? and tries = ?", id, tries);
  }

  retryCheckWrite(id: number, tries: number, due: number, error: string): void {
    this.run("update run_check_writes set due = ?, error = ? where run_id = ? and tries = ?", new Date(due).toISOString(), error.slice(0, 400), id, tries);
  }

  retryRunPublication(id: number, tries: number, error: string, blocked: boolean): void {
    const delay = Math.min(600_000, 5000 * 2 ** Math.min(tries - 1, 7));
    this.run("update run_publications set due = ?, error = ? where run_id = ? and tries = ? and due != '9999' and due > ?", blocked ? "9999" : new Date(Date.now() + delay).toISOString(), error, id, tries, now());
  }

  publicationError(id: number): string | null {
    return this.one<{ error: string | null }>("select error from run_publications where run_id = ? and due = '9999'", id)?.error ?? null;
  }

  /** Records the target commit of a run an older server queued without one; the first recorded value stays. */
  pinAccessBase(runId: number, target: string): string {
    this.run("update runs set access_base = ? where id = ? and access_base is null", target, runId);
    return this.run_(runId)?.access_base ?? target;
  }

  createRun(r: { project_id: number; pr: number; title: string | null; head: string; base: string; base_ref: string; token: string; fork?: boolean; automatic?: boolean; branch?: string | null; summary?: string | null }): number {
    const id = this.run(
      // `access_base` is the server's own record of the target the keys are decided against; the worker may move `base` on.
      "insert into runs (project_id, pr, title, head, base, access_base, base_ref, status, token, created, fork, automatic, branch, summary) values (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)",
      r.project_id,
      r.pr,
      r.title,
      r.head,
      r.base,
      r.base,
      r.base_ref,
      r.token,
      now(),
      r.fork ? 1 : 0,
      r.automatic ? 1 : 0,
      r.branch ?? null,
      r.summary ?? null,
    );
    waitPhase(this,id,"Queue wait");
    return id;
  }

  private cancelRuns(projectId: number, pr: number, reason: string, running: boolean, only?: number): Run[] {
    const at = now();
    const runs = this.all<Run>(
      `update runs set status = 'cancelled', finished = ?, error = ?
       where project_id = ? and pr = ? and (status = 'queued' or (? and status = 'running'))
         and (? is null or id = ?) returning *`,
      at, reason, projectId, pr, Number(running), only ?? null, only ?? null,
    );
    for (const r of runs) {
      this.run("update jobs set status = 'cancelled', finished = ? where run_id = ? and status = 'queued'", at, r.id);
      if (running && !r.branch && r.check_run_id) {
        this.run("insert into run_publications (run_id) values (?) on conflict do nothing", r.id);
      }
    }
    return runs;
  }

  /** Cancels queued runs for a closed PR. A job already claimed is left to the worker to clean up. */
  cancelQueuedRuns(projectId: number, pr: number, reason = "superseded by a newer push", only?: number): Run[] {
    return this.write(() => this.cancelRuns(projectId, pr, reason, false, only));
  }

  /** A new push cancels queued and running runs. Running jobs keep their sandbox through teardown. */
  supersedeRuns(projectId: number, pr: number, reason = "superseded by a newer push"): Run[] {
    return this.write(() => this.cancelRuns(projectId, pr, reason, true));
  }

  /** The replacement is the claim. A competing recovery sees it before it can create its own. */
  claimCiRecovery(skippedId: number, project: Project, run: Parameters<Db["createRun"]>[0], validate: () => void): Run | undefined {
    return this.write(() => {
      validate();
      const skipped = this.runsOfPr(run.project_id, run.pr, 1)[0];
      const current = this.project(run.project_id);
      if (skipped?.id !== skippedId || skipped.status !== "done" || skipped.outcome !== "SKIP"
        || !current?.active || current.setup !== "ready" || current.recipe !== project.recipe || current.gate !== project.gate || current.branches !== project.branches) return;
      return this.queueRun({ ...run, branch: null }).run;
    });
  }

  /** Only the latest run of a PR can restart on CI recovery. Older CI skips used a fixed error message. */
  ciRecoveryCandidates(after: number, limit: number): Run[] {
    return this.all<Run>(
      `select r.* from runs r join projects p on p.id = r.project_id
       where r.id > ? and r.status = 'done' and r.outcome = 'SKIP' and p.deleted is null
       and (r.ci_failed is not null or (r.verdict is null and (r.error glob 'the PR''s other checks failed first (*); gespann tests once they pass'
         or r.error glob 'could not read the PR''s other checks for an hour (*)')))
       and p.source is null and p.active = 1 and p.setup = 'ready' and p.recipe is not null
       and not exists (select 1 from pulls c where c.project_id = r.project_id and c.pr = r.pr)
       and not exists (select 1 from runs n where n.project_id = r.project_id and n.pr = r.pr and n.id > r.id)
       order by r.id limit ?`,
      after,
      limit,
    );
  }

  run_(id: number): Run | undefined {
    return this.one<Run>("select * from runs where id = ?", id);
  }

  /** How often this PR head was tested or queued, superseded runs not counted. */
  runsAtHead(projectId: number, pr: number, head: string): number {
    return this.one<{ n: number }>("select count(*) n from runs where project_id = ? and pr = ? and head = ? and status != 'cancelled'", projectId, pr, head)?.n ?? 0;
  }

  /** Keep the old results in history but stop using them to deduplicate tests or release the gate. */
  invalidateTestsAgainstOtherBranches(projectId: number, pr: number, base: string): void {
    this.run("update runs set obsolete = 1 where project_id = ? and pr = ? and base_ref != ? and status in ('done', 'failed') and obsolete = 0", projectId, pr, base);
  }

  /** The newest run of this PR head that still applies. */
  runForHead(projectId: number, pr: number, head: string): Run | undefined {
    return this.one<Run>("select * from runs where project_id = ? and pr = ? and head = ? and status != 'cancelled' and obsolete = 0 order by id desc limit 1", projectId, pr, head);
  }

  /** Completed attempts of this head against this target branch, oldest first. */
  completedAttempts(run: Pick<Run, "project_id" | "pr" | "head" | "base_ref" | "id">): Pick<Run, "id" | "outcome" | "error">[] {
    return this.all("select id, outcome, error from runs where project_id = ? and pr = ? and head = ? and base_ref = ? and id < ? and outcome is not null and status in ('done', 'failed') order by id", run.project_id, run.pr, run.head, run.base_ref, run.id);
  }

  /** The queued or running run of this PR head, if one is. */
  liveRunForHead(projectId: number, pr: number, head: string): Run | undefined {
    return this.one<Run>("select * from runs where project_id = ? and pr = ? and head = ? and status in ('queued', 'running') order by id desc limit 1", projectId, pr, head);
  }

  /** gespann keeps one comment per PR and edits it with each new result. */
  prComment(projectId: number, pr: number): number | null {
    return (
      this.hold(projectId, pr)?.comment_id ??
      this.one<{ comment_id: number }>("select comment_id from runs where project_id = ? and pr = ? and comment_id is not null order by id desc limit 1", projectId, pr)?.comment_id ??
      null
    );
  }

  /** The newest run whose result is in this comment (one comment per PR, edited by each run). */
  runWithComment(projectId: number, pr: number, commentId: number): Run | undefined {
    return this.one<Run>("select * from runs where project_id = ? and pr = ? and comment_id = ? order by id desc limit 1", projectId, pr, commentId);
  }

  /** PRs with a check that could have failed while the gate was on. Merged PRs need no update. */
  failedCheckPrs(projectId: number): number[] {
    return this.all<{ pr: number }>(
      `select distinct r.pr from runs r where r.project_id = ? and r.status = 'done' and r.check_run_id is not null
       and ((r.outcome = 'FAIL' and r.verdict is not null and r.conflict is null)
         or (r.outcome = 'BLOCKED' and instr(r.error, '100-page limit') > 0))
       and not exists (select 1 from pulls c where c.project_id = r.project_id and c.pr = r.pr and c.merged = 1)
       order by r.pr`,
      projectId,
    ).map((r) => r.pr);
  }

  /** The newest published check for this PR's current head. */
  runWithCheckForHead(projectId: number, pr: number, head: string): Run | undefined {
    return this.one<Run>("select * from runs where project_id = ? and pr = ? and head = ? and check_run_id is not null order by id desc limit 1", projectId, pr, head);
  }

  /** PRs gespann holds as drafts right now. */
  heldPrs(projectId: number): number[] {
    return this.all<{ pr: number }>("select pr from holds where project_id = ? and held = 1", projectId).map((h) => h.pr);
  }

  hold(projectId: number, pr: number): Hold | undefined {
    return this.one<Hold>("select * from holds where project_id = ? and pr = ?", projectId, pr);
  }

  recordRetarget(projectId: number, pr: number, branch: string): void {
    this.run("insert into holds (project_id, pr, target_branch, updated) values (?, ?, ?, ?) on conflict (project_id, pr) do update set target_branch = excluded.target_branch", projectId, pr, branch, now());
  }

  setHold(projectId: number, pr: number, fields: Partial<Pick<Hold, HoldFields>>): void {
    const h = this.hold(projectId, pr) ?? { held: 0, approved_by: null, approved_head: null, comment_id: null, test_head: null, test_by: null, access_owner: null, wait_head: null, wait_check: null, scan_head: null, scan: null };
    const next = { ...h, ...(fields.test_head !== undefined ? { access_owner: null } : {}), ...fields };
    this.run(
      "insert into holds (project_id, pr, held, approved_by, approved_head, comment_id, test_head, test_by, access_owner, wait_head, wait_check, scan_head, scan, updated) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (project_id, pr) do update set held = excluded.held, approved_by = excluded.approved_by, approved_head = excluded.approved_head, comment_id = excluded.comment_id, test_head = excluded.test_head, test_by = excluded.test_by, access_owner = excluded.access_owner, wait_head = excluded.wait_head, wait_check = excluded.wait_check, scan_head = excluded.scan_head, scan = excluded.scan, updated = excluded.updated",
      projectId,
      pr,
      next.held,
      next.approved_by,
      next.approved_head,
      next.comment_id,
      next.test_head,
      next.test_by,
      next.access_owner,
      next.wait_head,
      next.wait_check,
      next.scan_head,
      next.scan,
      now(),
    );
  }

  /** Creates a token and returns it; it cannot be read again. */
  createToken(userId: number, name: string): { id: number; token: string } {
    const token = `gsp_${randomBytes(24).toString("hex")}`;
    const id = this.run("insert into api_tokens (user_id, name, hash, hint, created, setup) values (?, ?, ?, ?, ?, 1)", userId, name, tokenHash(token), token.slice(-4), now());
    return { id, token };
  }

  tokens(userId: number): ApiToken[] {
    return this.all<ApiToken>("select id, name, hint, created, last_used, client from api_tokens where user_id = ? order by id desc", userId);
  }

  /** How many personal tokens a user has (OAuth sign-ins do not count). */
  personalTokens(userId: number): number {
    return this.one<{ n: number }>("select count(*) as n from api_tokens where user_id = ? and client is null", userId)?.n ?? 0;
  }

  /** Stores only a hash of the short-lived code returned to the client. */
  saveOAuthGrant(code: string, userId: number, client: string, name: string, redirect: string, challenge: string, expires: number, scope: OAuthScope): void {
    this.run("delete from oauth_grants where expires <= ?", Date.now());
    this.run(
      "insert into oauth_grants (hash, user_id, client, name, redirect, challenge, expires, scope) values (?, ?, ?, ?, ?, ?, ?, ?)",
      tokenHash(code), userId, client, name, redirect, challenge, expires, scope,
    );
  }

  /** Consumes the grant and issues tokens together under the SQLite write lock. */
  oauthGrantUser(code: string, client: string, challenge: string): User | undefined {
    const grant = this.one<{ user_id: number }>(
      "select user_id from oauth_grants where hash = ? and client = ? and challenge = ? and expires > ?",
      tokenHash(code), client, challenge, Date.now(),
    );
    return grant ? this.user(grant.user_id) : undefined;
  }

  exchangeOAuthGrant(code: string, client: string, redirect: string, challenge: string | null, requested: OAuthScope | undefined, allowedUserId: number | undefined): OAuthTokens | "unknown" | "redirect" | "verifier" | "scope" | "access" {
    return this.oauthWrite(() => {
      const grant = this.one<{ user_id: number; client: string; name: string; redirect: string; challenge: string; expires: number; scope: OAuthScope }>(
        "delete from oauth_grants where hash = ? returning user_id, client, name, redirect, challenge, expires, scope",
        tokenHash(code),
      );
      if (!grant || grant.expires <= Date.now() || grant.client !== client) return "unknown";
      if (redirect && redirect !== grant.redirect) return "redirect";
      if (challenge !== grant.challenge) return "verifier";
      if (requested && requested !== grant.scope) return "scope";
      if (grant.user_id !== allowedUserId) return "access";
      return this.createOAuthToken(grant.user_id, client, grant.name, grant.scope);
    });
  }

  private oauthWrite<T>(write: () => T): T {
    this.sql.exec("begin immediate");
    try {
      const result = write();
      this.sql.exec("commit");
      return result;
    } catch (err) {
      this.sql.exec("rollback");
      throw err;
    }
  }

  /** Starts an agent's OAuth sign-in: an access token and a refresh token, returned once. */
  private createOAuthToken(userId: number, client: string, name: string, scope: OAuthScope): OAuthTokens {
    // Sign-ins nobody renewed for a month cannot be renewed any more: drop them.
    this.run("delete from api_tokens where user_id = ? and client is not null and expires < ?", userId, new Date(Date.now() - REFRESH_DAYS * 86_400_000).toISOString());
    const access = `gsp_${randomBytes(24).toString("hex")}`;
    const id = this.run(
      "insert into api_tokens (user_id, name, hash, hint, created, client, expires, setup, oauth_scope) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      userId,
      name,
      tokenHash(access),
      access.slice(-4),
      now(),
      client,
      new Date(Date.now() + ACCESS_SECONDS * 1000).toISOString(),
      scope === "read write" ? 1 : 0,
      scope,
    );
    const family = randomBytes(16).toString("hex");
    const refresh = refreshToken(id, family);
    this.run("update api_tokens set refresh_hash = ?, family = ? where id = ?", tokenHash(refresh), tokenHash(family), id);
    return { access, refresh, scope };
  }

  oauthRefreshUser(raw: string, client: string): User | undefined {
    return this.one<User>("select u.* from users u join api_tokens t on u.id = t.user_id where t.refresh_hash = ? and t.client = ? and t.expires >= ?", tokenHash(raw), client, new Date(Date.now() - REFRESH_DAYS * 86_400_000).toISOString());
  }

  /**
   * Renews an OAuth sign-in: both tokens are replaced, the old refresh token stops working. When
   * `allowed` rejects the user, nothing changes and the result says so. A refresh token that was
   * already used ends the sign-in: either the agent or a thief holds a copy (RFC 9700 4.14.2).
   */
  refreshOAuthToken(refresh: string, client: string, allowed: (u: User) => boolean, requested?: OAuthScope): OAuthTokens | "unknown" | "denied" | "scope" {
    // A refresh token names its sign-in, so an old one is recognised however many renewals ago it was spent.
    const [, id, family] = /^gsr_(\d+)_([0-9a-f]{32})_[0-9a-f]{48}$/.exec(refresh) ?? [];
    if (!id || !family) return "unknown";
    return this.oauthWrite(() => {
      const row = this.one<{ id: number; user_id: number; expires: string; refresh_hash: string; family: string; oauth_scope: OAuthScope | null }>("select id, user_id, expires, refresh_hash, family, oauth_scope from api_tokens where id = ? and client = ?", Number(id), client);
      if (!row || row.family !== tokenHash(family)) return "unknown";
      if (row.refresh_hash !== tokenHash(refresh)) {
        this.run("delete from api_tokens where id = ?", row.id);
        return "unknown";
      }
      if (Date.parse(row.expires) < Date.now() - REFRESH_DAYS * 86_400_000) {
        this.run("delete from api_tokens where id = ?", row.id);
        return "unknown";
      }
      const user = this.user(row.user_id);
      if (!user || !allowed(user)) return "denied";
      const previous = row.oauth_scope ?? "read write";
      if (previous === "read" && requested === "read write") return "scope";
      const scope = requested ?? previous;
      const access = `gsp_${randomBytes(24).toString("hex")}`;
      const next = refreshToken(row.id, family);
      this.run(
        "update api_tokens set hash = ?, hint = ?, refresh_hash = ?, expires = ?, oauth_scope = ?, setup = case when ? then 0 else setup end where id = ?",
        tokenHash(access),
        access.slice(-4),
        tokenHash(next),
        new Date(Date.now() + ACCESS_SECONDS * 1000).toISOString(),
        row.oauth_scope === null && !requested ? null : scope,
        scope === "read" ? 1 : 0,
        row.id,
      );
      return { access, refresh: next, scope };
    });
  }

  deleteToken(userId: number, id: number): void {
    this.run("delete from api_tokens where user_id = ? and id = ?", userId, id);
  }

  /** The token's person and permissions. Notes when the token was used. */
  tokenUser(raw: string): (User & { token_setup: number; token_scope: OAuthScope | null }) | undefined {
    if (!raw.startsWith("gsp_")) return undefined;
    const hash = tokenHash(raw);
    const user = this.one<User & { token_setup: number; token_scope: OAuthScope | null }>("select u.*, t.setup as token_setup, t.oauth_scope as token_scope from api_tokens t join users u on u.id = t.user_id where t.hash = ? and (t.expires is null or t.expires > ?)", hash, now());
    if (user) this.run("update api_tokens set last_used = ? where hash = ?", now(), hash);
    return user;
  }

  /** Marks the PR merged or closed (at `closed`), or open again with null. */
  setPrClosed(projectId: number, pr: number, closed: { at: string; merged: boolean; title?: string | null; head?: string; baseRef?: string } | null): boolean {
    const previous = this.prClosure(projectId, pr);
    if (!closed) this.run("delete from pulls where project_id = ? and pr = ?", projectId, pr);
    else
      this.run(
        "insert into pulls (project_id, pr, closed, merged, title, merged_head, merged_base_ref) values (?, ?, ?, ?, ?, ?, ?) on conflict (project_id, pr) do update set closed = excluded.closed, merged = excluded.merged, title = coalesce(excluded.title, pulls.title), merged_head = excluded.merged_head, merged_base_ref = excluded.merged_base_ref",
        projectId,
        pr,
        closed.at,
        closed.merged ? 1 : 0,
        closed.title ?? null,
        closed.merged ? closed.head ?? null : null,
        closed.merged ? closed.baseRef ?? null : null,
      );
    return !!previous !== !!closed || !!previous?.merged !== !!closed?.merged;
  }

  /** The project's PRs that are merged or closed, as far as gespann heard. */
  closedPrs(projectId: number): { pr: number; merged: boolean }[] {
    return this.all<{ pr: number; merged: number }>("select pr, merged from pulls where project_id = ?", projectId).map((r) => ({ pr: r.pr, merged: r.merged === 1 }));
  }

  /** PRs with runs that can still change state. Merges are final and Lite branches have no PR. */
  prsToSync(): { project_id: number; pr: number }[] {
    return this.all(
      `select distinct r.project_id, r.pr from runs r join projects p on p.id = r.project_id
       where p.source is null and p.deleted is null and not exists (select 1 from pulls u where u.project_id = r.project_id and u.pr = r.pr and u.merged = 1)
       order by r.project_id, r.pr`,
    );
  }

  prClosure(projectId: number, pr: number): { merged: number } | undefined {
    return this.one("select merged from pulls where project_id = ? and pr = ?", projectId, pr);
  }

  /** The newest runs of one PR, superseded ones included. */
  runsOfPr(projectId: number, pr: number, limit = 20): Run[] {
    return this.all<Run>("select * from runs where project_id = ? and pr = ? order by id desc limit ?", projectId, pr, limit);
  }

  /** A PR's runs, newest first, with only what a run page compares: no verdict, progress or files. */
  runBriefsOfPr(projectId: number, pr: number, limit = 50): Pick<Run, "id" | "head" | "base" | "status" | "outcome" | "conflict" | "branch">[] {
    return this.all("select id, head, base, status, outcome, conflict, branch from runs where project_id = ? and pr = ? order by id desc limit ?", projectId, pr, limit);
  }

  jobOfRun(runId: number): Job | undefined {
    return this.one<Job>("select * from jobs where run_id = ? order by id desc limit 1", runId);
  }

  runByToken(token: string): Run | undefined {
    return this.one<Run>("select * from runs where token = ?", token);
  }

  /** Finished GitHub runs eligible for the on-disk media sweep. Lite branches never close. */
  runsForMediaSweep(): (Pick<Run, "id" | "project_id" | "pr" | "files"> & Pick<Project, "repo" | "repo_id" | "installation_id">)[] {
    return this.all(
      "select r.id, r.project_id, r.pr, r.files, p.repo, p.repo_id, p.installation_id from runs r join projects p on p.id = r.project_id where p.source is null and p.deleted is null and r.status in ('done', 'failed', 'cancelled') order by r.id",
    );
  }

  /** Older finished/failed/cancelled runs of the same PR that may still hold media on disk. */
  priorRunsWithMedia(projectId: number, pr: number, keepRunId: number): Pick<Run, "id" | "files">[] {
    return this.all(
      "select id, files from runs where project_id = ? and pr = ? and id < ? and media_cleared is null and status in ('done', 'failed', 'cancelled') order by id",
      projectId,
      pr,
      keepRunId,
    );
  }

  /** The project's PRs merged in [from, to), oldest first, as far as gespann heard. */
  mergedPrs(projectId: number, from: string, to: string): { pr: number; closed: string; title: string | null; merged_head: string | null; merged_base_ref: string | null }[] {
    return this.all("select pr, closed, title, merged_head, merged_base_ref from pulls where project_id = ? and merged = 1 and closed >= ? and closed < ? order by closed, pr", projectId, from, to);
  }

  /** Runs of the project that ended (with a verdict or without) in [from, to), oldest first. */
  endedRuns(projectId: number, from: string, to: string): Run[] {
    return this.all<Run>("select * from runs where project_id = ? and status in ('done', 'failed') and finished >= ? and finished < ? order by id", projectId, from, to);
  }

  /** Every run of these PRs, oldest first. */
  runsOfPrs(projectId: number, prs: number[]): Run[] {
    if (!prs.length) return [];
    return this.all<Run>(`select * from runs where project_id = ? and pr in (${prs.map(() => "?").join(", ")}) order by id`, projectId, ...prs);
  }

  /** Projects with a run that ended or a PR merged in [from, to). */
  projectsActiveIn(from: string, to: string): number[] {
    return this.all<{ project_id: number }>(
      `select project_id from (select project_id from runs where status in ('done', 'failed') and finished >= ? and finished < ?
         union select project_id from pulls where merged = 1 and closed >= ? and closed < ?)
       where project_id in (select id from projects where deleted is null) order by project_id`,
      from,
      to,
      from,
      to,
    ).map((r) => r.project_id);
  }

  /**
   * Whether the repair ran in each run (`repair.stage` in its job's journal) and fixed the copy so the
   * test ran again (`a2.reset`). The orchestrator writes the journal (`job_steps`); without that table, none.
   */
  repairSteps(runIds: number[]): Map<number, { tried: boolean; fixed: boolean }> {
    const out = new Map<number, { tried: boolean; fixed: boolean }>();
    if (!runIds.length || !this.one("select 1 from sqlite_master where type = 'table' and name = 'job_steps'")) return out;
    const rows = this.all<{ run_id: number; key: string }>(
      `select j.run_id, s.key from jobs j join job_steps s on s.job_id = j.id where j.run_id in (${runIds.map(() => "?").join(", ")}) and s.key in ('repair.stage', 'a2.reset')`,
      ...runIds,
    );
    for (const r of rows) {
      const s = out.get(r.run_id) ?? { tried: false, fixed: false };
      if (r.key === "repair.stage") s.tried = true;
      else s.fixed = true;
      out.set(r.run_id, s);
    }
    // A second attempt only starts after a repair.
    for (const s of out.values()) s.tried ||= s.fixed;
    return out;
  }

  /** Notes the week's report of the project as mailed; false when it already was. */
  markReportMailed(projectId: number, week: string): boolean {
    return Number(this.sql.prepare("insert or ignore into report_mails (project_id, week, sent) values (?, ?, ?)").run(projectId, week, now()).changes) > 0;
  }

  unmarkReportMailed(projectId: number, week: string): void {
    this.run("delete from report_mails where project_id = ? and week = ?", projectId, week);
  }

  createRelease(r: { project_id: number; token: string; start_day: string; end_day: string; instructions: string; content: string }): number {
    return this.run(
      "insert into releases (project_id, token, start_day, end_day, instructions, content, created, updated) values (?, ?, ?, ?, ?, ?, ?, ?)",
      r.project_id,
      r.token,
      r.start_day,
      r.end_day,
      r.instructions,
      r.content,
      now(),
      now(),
    );
  }

  release(id: number): Release | undefined {
    return this.one<Release>("select * from releases where id = ?", id);
  }

  releaseByToken(token: string): Release | undefined {
    return this.one<Release>("select * from releases where token = ?", token);
  }

  releases(projectId: number): Release[] {
    return this.all<Release>("select * from releases where project_id = ? order by id desc", projectId);
  }

  updateRelease(id: number, fields: Partial<Pick<Release, "content" | "instructions" | "job_id" | "published">>): void {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    const values = keys.map((k) => (fields as Record<string, string | number | null>)[k] ?? null);
    this.run(`update releases set ${keys.map((k) => `${k} = ?`).join(", ")}, updated = ? where id = ?`, ...values, now(), id);
  }

  runGeneration(projectId: number, pr: number): number {
    return this.one<{ generation: number }>("select generation from pr_run_generations where project_id = ? and pr = ?", projectId, pr)?.generation ?? 0;
  }

  advanceRunGeneration(projectId: number, pr: number): void {
    this.run("insert into pr_run_generations (project_id, pr, generation) values (?, ?, 1) on conflict (project_id, pr) do update set generation = generation + 1", projectId, pr);
  }

  observePull(projectId: number, pr: number, updatedAt?: string): boolean {
    if (updatedAt) {
      const wrote = this.sql.prepare(`insert into pr_observed_times values (?, ?, ?)
        on conflict(project_id, pr) do update set updated_at = excluded.updated_at
        where excluded.updated_at >= updated_at`).run(projectId, pr, updatedAt);
      if (!wrote.changes) return false;
    }
    this.advanceRunGeneration(projectId, pr);
    return true;
  }

  writeRunChange<T>(fn: () => T): T {
    return this.write(fn);
  }

  /** Queues the agent that writes the notes and links it to them in one step, so the orchestrator never takes a job without its notes. */
  enqueueRelease(projectId: number, releaseId: number): void {
    this.sql.exec("begin immediate");
    try {
      this.updateRelease(releaseId, { job_id: this.enqueue(projectId, "release") });
      this.sql.exec("commit");
    } catch (err) {
      this.sql.exec("rollback");
      throw err;
    }
  }

  /** Cancels a job that has not started; a running one ends by itself. */
  cancelJob(id: number): void {
    this.run("update jobs set status = 'cancelled', finished = ? where id = ? and status = 'queued'", now(), id);
  }

  deleteRelease(id: number): void {
    this.run("delete from releases where id = ?", id);
  }

  private hasTable(name: string): boolean {
    return !!this.one("select 1 from sqlite_schema where type = 'table' and name = ?", name);
  }

  /** Runs `fn` in one write transaction (deletion.ts: the checks and every mark commit together or not at all). */
  atomically<T>(fn: () => T): T {
    return this.write(fn);
  }

  /**
   * Deletes a project for its users at once (deletion.ts): it leaves every list, its PRs are no longer tested, its queued
   * jobs and runs are cancelled (a running job sees its run or project gone and ends through its own teardown), the
   * merge gate lets go of its PRs, its stored keys and alert streaks go and its published notes go offline. A check
   * that waited for a maintainer is queued to be cancelled on GitHub. The rest goes with `purgeProject` once its jobs
   * ended. The runs whose GitHub check must say they were cancelled are returned. False when the project is unknown or
   * already deleted.
   */
  markProjectDeleted(id: number, reason: string): { runs: Run[] } | false {
    return this.write(() => {
      const at = now();
      const marked = Number(this.sql.prepare("update projects set deleted = ?, active = 0 where id = ? and deleted is null").run(at, id).changes);
      if (!marked) return false as const;
      const runs = this.all<Run>(
        "update runs set status = 'cancelled', finished = ?, error = ? where project_id = ? and status in ('queued', 'running') returning *",
        at, reason, id,
      );
      this.run("update jobs set status = 'cancelled', finished = ? where project_id = ? and status = 'queued'", at, id);
      const p = this.project(id);
      if (p && p.source === null) {
        // The gate releases held drafts and failed checks the way it does when someone turns it off.
        this.run("update projects set gate = 0 where id = ?", id);
        this.run("update pr_run_generations set generation = generation + 1 where project_id = ?", id);
        this.requestGateRelease(id);
        // Fork heads that waited for a maintainer: their pending checks are cancelled until GitHub took it (deletion.ts).
        for (const w of this.all<{ wait_check: number }>("select wait_check from holds where project_id = ? and wait_check is not null", id)) {
          this.addDeletionWork("wait_check", id, JSON.stringify({ installation: p.installation_id, repo: p.repo, check: w.wait_check }));
        }
      }
      this.run("delete from project_access where project_id = ?", id);
      this.run("delete from alert_streaks where project_id = ?", id);
      this.run("update releases set published = null where project_id = ?", id);
      return { runs };
    });
  }

  /** The projects a user added and owns, not deleted. Deleting the account deletes them too. */
  ownedProjects(userId: number): Project[] {
    return this.all<Project>("select * from projects where owner_id = ? and deleted is null order by repo", userId);
  }

  /** A deleted project of this repository still waits for its jobs to end; the repository can be added again once it is gone. */
  repoBeingDeleted(repoId: number, repo: string): boolean {
    return !!this.one("select 1 from projects where deleted is not null and ((source is null and repo_id = ?) or repo = ?)", repoId, repo);
  }

  /** Whether a project still has its rows (an id holder a purge kept does not count). */
  projectRowsLeft(id: number): boolean {
    return !!this.one("select 1 from projects where id = ? and id not in (select id from id_holders where tbl = 'projects')", id);
  }

  /** Deleted projects still to purge, oldest first (not the id holders a purge kept). */
  deletedProjects(): Project[] {
    return this.all<Project>("select * from projects where deleted is not null and id not in (select id from id_holders where tbl = 'projects') order by deleted, id");
  }

  /**
   * Records work a deletion still owes (deletion.ts): kept until it is done, retried every minute. `hook` names the
   * server module hook that must succeed first; the work waits for it, also across a restart without that module.
   */
  addDeletionWork(kind: DeletionWorkKind, target: number, payload: string, hook: DeletionHook | null = null): void {
    this.run("insert into deletion_work (kind, target, payload, hook, created) values (?, ?, ?, ?, ?) on conflict do nothing", kind, target, payload, hook, now());
  }

  deletionWork(kind?: DeletionWorkKind): DeletionWork[] {
    return kind
      ? this.all<DeletionWork>("select * from deletion_work where kind = ? order by id", kind)
      : this.all<DeletionWork>("select * from deletion_work order by id");
  }

  /** This exact piece of work is done: its id (never reused) and its content must both match. */
  deletionDone(w: DeletionWork): void {
    this.run("delete from deletion_work where id = ? and kind = ? and target = ? and payload = ?", w.id, w.kind, w.target, w.payload);
  }

  deletionFailed(w: DeletionWork, error: string): void {
    this.run("update deletion_work set tries = tries + 1, error = ? where id = ? and kind = ? and target = ? and payload = ?", error.slice(0, 500), w.id, w.kind, w.target, w.payload);
  }

  /** The job end a purge kept for the server module was told after all (jobs.ts): it is not told again. */
  forgetJobEnd(jobId: number): void {
    this.run("delete from deletion_work where kind = 'job_end' and target = ?", jobId);
  }

  /** The sandboxes the orchestrator still has to remove for a project: slots, quarantined ones and retired ones. */
  private projectSandboxes(id: number): string[] {
    const ids = this.all<{ sandbox_id: string }>("select sandbox_id from slots where project_id = ?", id).map((s) => s.sandbox_id);
    if (this.hasTable("slot_cleanup")) {
      ids.push(...this.all<{ sandbox_id: string }>("select sandbox_id from slot_cleanup where project_id = ?", id).map((s) => s.sandbox_id));
    }
    // A reserved or retired sandbox waits for the provider to remove it (orchestrator/src/db.rs reserve_create,
    // retire_slot). An orchestrator from before `project_id` names only the job.
    if (this.hasTable("sandbox_creates")) {
      const byProject = this.one("select 1 from pragma_table_info('sandbox_creates') where name = 'project_id'") ? "project_id = ? or " : "";
      ids.push(...this.all<{ sandbox_id: string | null; key: string }>(
        `select sandbox_id, key from sandbox_creates where ${byProject}job_id in (select id from jobs where project_id = ?)`, ...(byProject ? [id, id] : [id]),
      ).map((c) => c.sandbox_id ?? c.key));
    }
    return ids;
  }

  /**
   * What a deleted project still waits for before `purgeProject` may remove it. `jobs` is never skipped: a job still
   * running would be lost; `sandboxes` waits up to seven days (deletion.ts).
   */
  purgeBlockers(id: number): { jobs: number; sandboxes: number; billing: number; github: number } {
    const n = (q: string, ...p: (string | number)[]) => this.one<{ n: number }>(q, ...p)?.n ?? 0;
    return {
      jobs: n("select count(*) n from jobs where project_id = ? and status in ('queued', 'running')", id),
      sandboxes: this.projectSandboxes(id).length,
      // The server module still has to hear that a job ended (sandbox time).
      billing: n("select count(*) n from jobs where project_id = ? and started is not null and finished is not null and ended_noted is null", id),
      // Check runs still to complete on GitHub and drafts the gate still holds.
      github: n("select count(*) n from run_publications q join runs r on r.id = q.run_id where r.project_id = ? and q.due != '9999'", id)
        + n("select count(*) n from run_check_writes q join runs r on r.id = q.run_id where r.project_id = ?", id)
        + n("select count(*) n from gate_check_writes q join runs r on r.id = q.run_id where r.project_id = ?", id)
        + n("select count(*) n from gate_release_requests where project_id = ?", id)
        + n("select count(*) n from deletion_work where kind = 'wait_check' and target = ?", id),
    };
  }

  /**
   * Removes every row of a deleted project, in one transaction. Its folders under DATA_DIR are recorded as deletion
   * work in the same transaction, and so is the end of each job the server module has not heard yet (`jobEnds`, built
   * from the rows before they go). Returns the sandboxes still known (they may still exist at the provider).
   */
  purgeProject(id: number, jobEnds: (jobs: Job[]) => { job: number; payload: string }[] = () => []): { runs: number; releases: number; sandboxes: string[] } | undefined {
    return this.write(() => {
      const p = this.one<Project>("select * from projects where id = ? and deleted is not null and id not in (select id from id_holders where tbl = 'projects')", id);
      if (!p) return undefined;
      const runs = this.all<{ id: number }>("select id from runs where project_id = ?", id).map((r) => r.id);
      const jobs = this.all<{ id: number }>("select id from jobs where project_id = ?", id).map((j) => j.id);
      const releases = this.all<{ id: number }>("select id from releases where project_id = ?", id).map((r) => r.id);
      const sandboxes = this.projectSandboxes(id);
      const unbilled = this.all<Job>("select * from jobs where project_id = ? and started is not null and finished is not null and ended_noted is null order by id", id);
      for (const end of jobEnds(unbilled)) this.addDeletionWork("job_end", end.job, end.payload, "jobEnded");
      for (const dir of [...runs.map((r) => `runs/${r}`), ...releases.map((r) => `releases/${r}`), `projects/${id}`]) {
        this.addDeletionWork("files", id, dir);
      }
      const runList = JSON.stringify(runs);
      const jobList = JSON.stringify(jobs);
      const inRuns = "(select value from json_each(?))";
      // Rows keyed to runs. Most cascade; the rest are named.
      this.run(`delete from ratings where run_id in ${inRuns}`, runList);
      this.run(`delete from webhook_deliveries where run_id in ${inRuns}`, runList);
      for (const table of ["gate_check_writes", "run_publications", "run_check_writes", "run_spans", "run_clocks"]) {
        this.run(`delete from ${table} where run_id in ${inRuns}`, runList);
      }
      // The orchestrator's rows keyed to jobs (its own tables, there only when it ran on this database).
      for (const [table, column] of [["sandbox_intervals", "job_id"], ["job_steps", "job_id"], ["job_procs", "job_id"], ["model_grants", "job"], ["credential_writes", "job"], ["credential_leases", "job"]] as const) {
        if (this.hasTable(table)) this.run(`delete from ${table} where ${column} in ${inRuns}`, jobList);
      }
      if (this.hasTable("outbox")) {
        this.run(`delete from outbox where json_valid(payload) and (json_extract(payload, '$.jobId') in ${inRuns} or json_extract(payload, '$.runId') in ${inRuns})`, jobList, runList);
      }
      if (this.hasTable("slot_cleanup")) this.run("delete from slot_cleanup where project_id = ?", id);
      this.run("delete from slots where project_id = ?", id);
      this.run("delete from releases where project_id = ?", id);
      // A row holding its table's highest id stays, scrubbed, so that id is never handed out again (id_holders).
      const top = (table: string) => this.one<{ id: number | null }>(`select max(id) id from ${table}`)?.id ?? null;
      const topJob = top("jobs");
      const topRun = top("runs");
      const holdJob = topJob !== null && jobs.includes(topJob) ? topJob : null;
      const holdRun = topRun !== null && runs.includes(topRun) ? topRun : null;
      if (holdJob !== null) this.holdId("jobs", holdJob, ["project_id", "kind", "status", "created"], {});
      this.run("delete from jobs where project_id = ? and id is not ?", id, holdJob);
      if (holdRun !== null) this.holdId("runs", holdRun, ["project_id", "status", "created"], { pr: "0", head: "''", base: "''", base_ref: "''", token: "'purged-' || id" });
      this.run("delete from runs where project_id = ? and id is not ?", id, holdRun);
      for (const table of ["holds", "pulls", "pr_run_generations", "pr_observed_times", "gate_release_requests", "alert_streaks", "project_access", "report_mails"]) {
        this.run(`delete from ${table} where project_id = ?`, id);
      }
      // Wait checks GitHub never took: given up with the project (deletion.ts logs them).
      this.run("delete from deletion_work where kind = 'wait_check' and target = ?", id);
      // The CI state of the repository's commits: one project per repository, so it is this project's.
      if (p.source === null && !this.one("select 1 from projects where repo_id = ? and id != ?", p.repo_id, id)) {
        this.run("delete from ci_check_changes where repo_id = ?", p.repo_id);
      }
      if (holdJob !== null || holdRun !== null || top("projects") === id) {
        this.holdId("projects", id, ["owner_id", "setup", "created", "deleted"], { installation_id: "0", repo: "'purged-' || id", repo_id: "-id", default_branch: "''" });
      } else {
        this.run("delete from projects where id = ?", id);
      }
      // An account deleted while it still owned this project goes with its last project.
      this.purgeDeletedUsers();
      return { runs: runs.length, releases: releases.length, sandboxes };
    });
  }

  /**
   * Deletes a user's account (deletion.ts). The projects they own must be marked deleted before. Removes sign-ins (sessions,
   * agent tokens and OAuth grants), linked sign-in methods, repository access, alert rules, ratings, and every key and
   * setting on the user's row (GitHub token, agent keys and sign-ins, Linear and Jira keys, mail address). The row goes
   * at once, or with the last of their projects when one still waits for its jobs; until then it holds no name, login or
   * key, and nothing writes to it any more (the trigger deleted_users_stay_empty).
   */
  deleteUser(userId: number): boolean {
    return this.write(() => {
      const user = this.user(userId);
      if (!user || user.deleted) return false;
      if (this.one("select 1 from projects where owner_id = ? and deleted is null", userId)) throw new Error("delete the user's projects first");
      for (const table of ["sessions", "api_tokens", "oauth_grants", "sign_in_starts", "identities", "user_repos", "alert_rules", "ratings"]) {
        this.run(`delete from ${table} where user_id = ?`, userId);
      }
      if (this.hasTable("login_renewals")) this.run("delete from login_renewals where user_id = ?", userId);
      // Other projects remember who approved their key list or asked for a setup; the account is gone from them too.
      this.run("update projects set access_by = null where access_by = ?", userId);
      this.run("update projects set setup_request_by = null where setup_request_by = ?", userId);
      this.run("update jobs set access_by = null where access_by = ?", userId);
      this.run("update holds set access_owner = null where access_owner = ?", userId);
      // Every other column back to its default: sealed keys, sign-ins, mail address, limits. A column added later is cleared too.
      const keep = new Set(["id", "github_id", "login", "created", "deleted"]);
      const cols = this.all<{ name: string; notnull: number; dflt_value: string | null }>("pragma table_info(users)").filter((c) => !keep.has(c.name));
      const sets = cols.map((c) => `"${c.name}" = ${c.notnull && c.dflt_value !== null ? c.dflt_value : "null"}`);
      // A negative GitHub id never matches a sign-in: signing in again starts a new account.
      this.run(`update users set ${[...sets, "github_id = -id", "login = 'deleted'", "deleted = ?"].join(", ")} where id = ?`, now(), userId);
      this.purgeDeletedUsers();
      return true;
    });
  }

  /** Removes deleted accounts that no project refers to any more, but not the one holding the highest id (id_holders). */
  private purgeDeletedUsers(): void {
    this.run("delete from users where deleted is not null and not exists (select 1 from projects where owner_id = users.id) and id < (select max(id) from users)");
  }

  /**
   * Keeps a purged row only for its id: every column but `keep` goes back to its default (null where it has none),
   * `set` gives SQL for the original not-null columns. The row stays out of every list (its project is deleted).
   */
  private holdId(table: "jobs" | "runs" | "projects", id: number, keep: string[], set: Record<string, string>): void {
    const cols = this.all<{ name: string; dflt_value: string | null }>(`pragma table_info(${table})`)
      .filter((c) => c.name !== "id" && !keep.includes(c.name) && !(c.name in set));
    const sets = [...cols.map((c) => `"${c.name}" = ${c.dflt_value ?? "null"}`), ...Object.entries(set).map(([k, v]) => `"${k}" = ${v}`)];
    this.run(`update ${table} set ${sets.join(", ")} where id = ?`, id);
    this.run("insert into id_holders (tbl, id) values (?, ?) on conflict do nothing", table, id);
  }

  /**
   * Removes the id holders a purge kept once their table has a newer row: SQLite then hands out ids above that one.
   * Jobs and runs first, then their projects, then deleted accounts no project refers to.
   */
  releaseIdHolders(): void {
    this.write(() => {
      for (const table of ["jobs", "runs", "projects"] as const) {
        const unused = table === "projects" ? " and not exists (select 1 from jobs j where j.project_id = x.id) and not exists (select 1 from runs r where r.project_id = x.id)" : "";
        this.run(`delete from ${table} as x where id in (select id from id_holders where tbl = '${table}') and id < (select max(id) from ${table})${unused}`);
        this.run(`delete from id_holders where tbl = '${table}' and id not in (select id from ${table})`);
      }
      this.purgeDeletedUsers();
    });
  }

  runs(projectId: number, limit = 50): Run[] {
    return this.all<Run>("select * from runs where project_id = ? order by id desc limit ?", projectId, limit);
  }

  /**
   * One page of the project's runs for the runs list, newest first: older than `before`, ending as `result`
   * (the words of web/src/runs.ts `result`), and matching `q`, a PR number or words of the title or branch.
   * `more`: older runs match too.
   */
  runsPage(projectId: number, o: { before?: number; result?: string; q?: string; limit: number }): { runs: Run[]; more: boolean } {
    const where = ["project_id = ?"];
    const args: (string | number)[] = [projectId];
    if (o.before) {
      where.push("id < ?");
      args.push(o.before);
    }
    if (o.result) {
      where.push(`${RUN_RESULT} = ?`);
      args.push(o.result);
    }
    if (o.q) where.push(runMatch(o.q, args));
    const rows = this.all<Run>(`select * from runs where ${where.join(" and ")} order by id desc limit ?`, ...args, o.limit + 1);
    return { runs: rows.slice(0, o.limit), more: rows.length > o.limit };
  }

  /** How many of the project's runs (matching `q`, as in runsPage) ended which way. */
  runCounts(projectId: number, q?: string): Record<string, number> {
    const args: (string | number)[] = [projectId];
    const match = q ? ` and ${runMatch(q, args)}` : "";
    return Object.fromEntries(this.all<{ result: string; n: number }>(`select ${RUN_RESULT} as result, count(*) as n from runs where project_id = ?${match} group by 1`, ...args).map((r) => [r.result, r.n]));
  }

  /**
   * Of these projects, each open pull request (or lite branch) whose latest run that was not cancelled
   * failed, was blocked, or broke off before a verdict: what the runs list puts under "Needs a look" and
   * "Could not test" (web/src/runs.ts groupByPr), across projects, newest first. A PR that is merged or
   * closed, or whose newest head waits for a maintainer, is not here.
   */
  attentionRuns(projectIds: number[]): Pick<Run, "id" | "project_id" | "pr" | "title" | "branch" | "status" | "outcome" | "conflict" | "created" | "finished">[] {
    if (!projectIds.length) return [];
    return this.all(ATTENTION_RUNS, JSON.stringify(projectIds));
  }

  /**
   * Of these projects, the open pull requests whose newest head waits for a maintainer's `/gespann test`
   * (fork.ts), with the newest title gespann knows for each. A head that has a run already does not wait.
   */
  approvalWaits(projectIds: number[]): { project_id: number; pr: number; title: string | null; at: string }[] {
    if (!projectIds.length) return [];
    return this.all(
      `select h.project_id, h.pr, h.updated as at,
         (select title from runs t where t.project_id = h.project_id and t.pr = h.pr and t.title is not null order by t.id desc limit 1) as title
       from holds h
       where h.project_id in (select value from json_each(?)) and ${WAITING}
         and not exists (select 1 from pulls u where u.project_id = h.project_id and u.pr = h.pr)
       order by h.updated desc`,
      JSON.stringify(projectIds),
    );
  }

  /** A run of these projects is queued or running. */
  anyRunActive(projectIds: number[]): boolean {
    if (!projectIds.length) return false;
    return !!this.one(ANY_RUN_ACTIVE, JSON.stringify(projectIds));
  }

  /** When the project's newest setup job ended (or was queued, if it has not ended). */
  setupEnded(projectId: number): string | null {
    return this.one<{ at: string | null }>("select coalesce(finished, created) as at from jobs where project_id = ? and kind = 'setup' order by id desc limit 1", projectId)?.at ?? null;
  }

  updateRun(id: number, fields: Partial<Omit<Run, "id">>): void {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    const values = keys.map((k) => (fields as Record<string, string | number | null>)[k] ?? null);
    this.run(`update runs set ${keys.map((k) => `${k} = ?`).join(", ")} where id = ?`, ...values, id);
  }
}

/**
 * The hold `h` waits for a maintainer: its head has a waiting check (app.ts waitForMaintainer) and no run yet.
 * The run check matters because the wait is cleared only when the waiting check was created.
 */
const WAITING = "h.wait_head is not null and not exists (select 1 from runs w where w.project_id = h.project_id and w.pr = h.pr and w.head = h.wait_head)";

/** What a run ended as, in SQL: the same order of rules as web/src/runs.ts `result`. */
const RUN_RESULT = "(case when status in ('running', 'queued', 'cancelled') then status when coalesce(conflict, '') != '' then 'conflict' when status = 'failed' then 'error' when outcome = 'PASS' then 'pass' when outcome = 'BLOCKED' then 'blocked' when outcome = 'SKIP' then 'skip' else 'fail' end)";

/**
 * Db.attentionRuns. The latest run per PR comes from the partial index `runs_open` (its `where` must match
 * `status != 'cancelled'` word for word); merged and closed PRs drop out before the grouping, which keeps it small.
 */
export const ATTENTION_RUNS = `select r.id, r.project_id, r.pr, r.title, r.branch, r.status, r.outcome, r.conflict, r.created, r.finished
  from runs r
  join (select g.project_id, g.pr, max(g.id) as id from runs g
        where g.project_id in (select value from json_each(?)) and g.status != 'cancelled'
          and not exists (select 1 from pulls u where u.project_id = g.project_id and u.pr = g.pr)
        group by g.project_id, g.pr) l on l.id = r.id
  where ${RUN_RESULT} in ('fail', 'blocked', 'error')
    and not exists (select 1 from holds h where h.project_id = r.project_id and h.pr = r.pr and ${WAITING})
  order by coalesce(r.finished, r.created) desc, r.id desc`;

/** Db.anyRunActive: only queued and running runs, from the partial index `runs_active`. */
export const ANY_RUN_ACTIVE = "select 1 from runs where status in ('queued', 'running') and project_id in (select value from json_each(?)) limit 1";

/** A runs filter: `#412` or `412` also finds the PR by number; any text finds words of the title or the lite branch. */
function runMatch(q: string, args: (string | number)[]): string {
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const num = /^#?(\d{1,9})$/.exec(q)?.[1];
  args.push(like, like);
  if (num) args.push(Number(num));
  return `(title like ? escape '\\' or branch like ? escape '\\'${num ? " or pr = ?" : ""})`;
}
