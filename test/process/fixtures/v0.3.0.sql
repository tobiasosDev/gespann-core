-- Schema emitted by the released v0.3.0 Node Db constructor (5d8cccd).
-- Includes that release's migrations, before projects.source and projects.kits.
CREATE TABLE settings (key text primary key, value text not null);
CREATE TABLE users (
  id integer primary key, github_id integer unique not null, login text not null,
  name text, avatar text, created text not null, codex_state text not null default 'none', codex_login text, codex_auth text, codex_account text, codex_model text, repos_synced text, max_jobs integer, job_cap integer, job_priority integer, agent text not null default 'codex', openrouter_key text, openrouter_label text, openrouter_model text, openrouter_context integer, claude_key text, claude_label text, claude_model text, copilot_key text, copilot_label text, copilot_model text, grok_key text, grok_label text, grok_model text, copilot_login_state text, copilot_login text, grok_login_state text, grok_login text, grok_auth text, email text, email_source text, email_pending text, github_token text, linear_key text, linear_workspace text, jira_url text, jira_user text, jira_token text, jira_site text);
CREATE TABLE sessions (
  id text primary key, user_id integer not null references users(id), created text not null, expires text not null);
CREATE TABLE user_repos (
  user_id integer not null, repo_id integer not null, installation_id integer not null, account text not null,
  full_name text not null, private integer not null, default_branch text not null,
  primary key (user_id, repo_id));
CREATE TABLE projects (
  id integer primary key, owner_id integer not null references users(id), installation_id integer not null,
  repo text not null unique, repo_id integer not null, default_branch text not null,
  criteria text not null default '', model text, sandbox_id text,
  codex text not null default 'none', codex_login text,
  setup text not null default 'none', setup_error text, recipe text, notes text,
  active integer not null default 0, created text not null, suggestion text, bundle integer not null default 0, viewports text not null default '', platform text not null default 'linux', private integer not null default 1, branches text, gate integer not null default 0, target_images integer not null default 1);
CREATE TABLE runs (
  id integer primary key, project_id integer not null references projects(id), pr integer not null, title text,
  head text not null, base text not null, base_ref text not null,
  status text not null, outcome text, verdict text, check_run_id integer, comment_id integer,
  token text not null, files text not null default '[]',
  created text not null, started text, finished text, error text, conflict text, fork integer not null default 0, progress text, media_cleared text);
CREATE TABLE jobs (
  id integer primary key, project_id integer not null references projects(id), kind text not null,
  status text not null, run_id integer references runs(id),
  created text not null, started text, finished text, error text, log text not null default '', restarts integer not null default 0, heartbeat text, procs text not null default '[]', not_before text, ended_noted text, waiting text, waiting_priority integer);
CREATE TABLE holds (
  project_id integer not null references projects(id), pr integer not null,
  held integer not null default 0, approved_by text, approved_head text, comment_id integer, updated text not null,
  test_head text, test_by text, wait_head text, wait_check integer, scan_head text, scan text,
  primary key (project_id, pr));
CREATE TABLE pulls (
  project_id integer not null references projects(id), pr integer not null,
  closed text not null, merged integer not null default 0, title text,
  primary key (project_id, pr));
CREATE TABLE slots (
  id integer primary key, project_id integer not null references projects(id), sandbox_id text not null,
  job_id integer, bundle integer not null default 0, fork integer not null default 0);
CREATE TABLE api_tokens (
  id integer primary key, user_id integer not null references users(id), name text not null,
  hash text not null unique, hint text not null, created text not null, last_used text, client text, refresh_hash text, expires text, family text, setup integer not null default 0);
CREATE TABLE alert_rules (
  user_id integer not null references users(id), category text not null, "on" integer not null, after integer not null,
  primary key (user_id, category));
CREATE TABLE alert_streaks (
  project_id integer not null references projects(id), category text not null,
  count integer not null default 0, mailed integer not null default 0, primary key (project_id, category));
CREATE TABLE identities (
  provider text not null, subject text not null, user_id integer not null references users(id),
  email text, created text not null, primary key (provider, subject));
CREATE TABLE project_access (
  project_id integer not null references projects(id), name text not null,
  sealed text not null, hint text not null, updated text not null, primary key (project_id, name));
CREATE TABLE releases (
  id integer primary key autoincrement, project_id integer not null references projects(id), token text not null unique,
  start_day text not null, end_day text not null, instructions text not null default '', content text not null,
  job_id integer, published text, created text not null, updated text not null);
CREATE TABLE report_mails (
  project_id integer not null references projects(id), week text not null, sent text not null, primary key (project_id, week));
CREATE INDEX runs_project on runs(project_id, id);
CREATE INDEX jobs_status on jobs(status, id);
CREATE INDEX releases_project on releases(project_id, id);
CREATE UNIQUE INDEX api_tokens_refresh on api_tokens(refresh_hash);
