-- A database as gespann made it at 740df4aa (before deletion), with one user, project, run and job: test/deletion.test.ts and orchestrator/src/db.rs open it with the current schema.
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE settings (key text primary key, value text not null);
INSERT INTO settings VALUES('session_hashes','1');
CREATE TABLE github_ci_backoff (
  installation_id integer primary key, retry_at integer not null, failures integer not null);
CREATE TABLE users (
  id integer primary key, github_id integer unique not null, login text not null,
  name text, avatar text, created text not null, codex_state text not null default 'none', codex_login text, codex_login_request text, codex_auth text, codex_account text, codex_model text, repos_synced text, repos_dirty text, repos_outage integer not null default 0, max_jobs integer, job_cap integer, job_priority integer, agent text not null default 'codex', openrouter_key text, openrouter_label text, openrouter_model text, openrouter_context integer, claude_key text, claude_label text, claude_model text, copilot_key text, copilot_label text, copilot_model text, grok_key text, grok_label text, grok_model text, copilot_login_state text, copilot_login text, copilot_login_request text, grok_login_state text, grok_login text, grok_login_request text, grok_auth text, email text, email_source text, email_pending text, github_token text, linear_key text, linear_workspace text, jira_url text, jira_user text, jira_token text, jira_site text);
INSERT INTO users VALUES(1,101,'base-owner',NULL,NULL,'2026-12-07T18:47:26.543Z','none',NULL,NULL,NULL,NULL,NULL,NULL,NULL,0,NULL,NULL,NULL,'codex',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
CREATE TABLE sign_in_starts (
  user_id integer not null references users(id) on delete cascade, agent text not null, at text not null);
CREATE TABLE sessions (
  id text primary key, user_id integer not null references users(id), created text not null, expires text not null);
CREATE TABLE user_repos (
  user_id integer not null, repo_id integer not null, installation_id integer not null, account text not null,
  full_name text not null, private integer not null, default_branch text not null, role text,
  primary key (user_id, repo_id));
CREATE TABLE projects (
  id integer primary key, owner_id integer not null references users(id), installation_id integer not null,
  repo text not null unique, repo_id integer not null, default_branch text not null,
  criteria text not null default '', model text, sandbox_id text,
  codex text not null default 'none', codex_login text,
  setup text not null default 'none', setup_error text, recipe text, notes text,
  active integer not null default 0, created text not null, suggestion text, bundle integer not null default 0, source text, viewports text not null default '', platform text not null default 'linux', private integer not null default 1, branches text, access_recipe text, access_origin text, access_by integer, access_at text, setup_request_by integer, gate integer not null default 0, target_images integer not null default 1, tracker_policy text, kits text not null default '', jira_legacy_scope text);
INSERT INTO projects VALUES(1,1,9,'org/base',77,'main','',NULL,NULL,'none',NULL,'none',NULL,NULL,NULL,0,'2026-12-07T18:47:26.543Z',NULL,0,NULL,'','linux',1,NULL,NULL,NULL,NULL,NULL,NULL,0,1,NULL,'',NULL);
CREATE TABLE gate_check_writes (
  token text primary key, run_id integer not null references runs(id) on delete cascade,
  check_id integer not null, retry_at integer not null);
CREATE TABLE gate_release_requests (
  project_id integer primary key references projects(id) on delete cascade,
  token text not null
);
CREATE TABLE runs (
  id integer primary key, project_id integer not null references projects(id), pr integer not null, title text,
  head text not null, base text not null, base_ref text not null,
  status text not null, outcome text, verdict text, check_run_id integer, comment_id integer,
  token text not null, files text not null default '[]',
  created text not null, started text, finished text, error text, conflict text, fork integer not null default 0, tracker_context text, tracker_notice text, ci_failed text, progress text, media_cleared text, media_cleared_reason text, automatic integer not null default 0, obsolete integer not null default 0, access_mode text, access_base text, branch text, summary text);
INSERT INTO runs VALUES(1,1,1,NULL,'h','b','main','queued',NULL,NULL,NULL,NULL,'tttttttttttttttttttttttttttttttt','[]','2026-12-07T18:47:26.544Z',NULL,NULL,NULL,NULL,0,NULL,NULL,NULL,NULL,NULL,NULL,0,0,NULL,'b',NULL,NULL);
CREATE TABLE jobs (
  id integer primary key, project_id integer not null references projects(id), kind text not null,
  status text not null, run_id integer references runs(id),
  created text not null, started text, finished text, error text, log text not null default '', access_by integer, restarts integer not null default 0, heartbeat text, procs text not null default '[]', not_before text, ended_noted text, waiting text, waiting_priority integer);
INSERT INTO jobs VALUES(1,1,'run','queued',1,'2026-12-07T18:47:26.544Z',NULL,NULL,NULL,'',NULL,0,NULL,'[]',NULL,NULL,NULL,NULL);
CREATE TABLE ci_check_changes (
  repo_id integer not null, head text not null, revision integer not null, primary key (repo_id, head));
CREATE TABLE run_publications (
  run_id integer primary key references runs(id) on delete cascade,
  tries integer not null default 0, due text not null default '', error text, revision integer not null default 0);
CREATE TABLE run_check_writes (
  run_id integer primary key references runs(id) on delete cascade,
  check_id integer not null, tries integer not null default 0, due text not null default '', error text);
CREATE TABLE webhook_deliveries (
  id text primary key, event text not null, body text, run_id integer references runs(id),
  tries integer not null default 0, due text default '', error text, created text not null default '', body_hash text);
CREATE TABLE pr_run_generations (
  project_id integer not null references projects(id) on delete cascade,
  pr integer not null, generation integer not null,
  primary key (project_id, pr)
);
INSERT INTO pr_run_generations VALUES(1,1,1);
CREATE TABLE pr_observed_times (project_id integer not null references projects(id) on delete cascade, pr integer not null, updated_at text not null, primary key (project_id, pr));
CREATE TABLE holds (
  project_id integer not null references projects(id), pr integer not null,
  held integer not null default 0, approved_by text, approved_head text, comment_id integer, updated text not null,
  test_head text, test_by text, access_owner integer, wait_head text, wait_check integer, scan_head text, scan text, target_branch text,
  primary key (project_id, pr));
CREATE TABLE pulls (
  project_id integer not null references projects(id), pr integer not null,
  closed text not null, merged integer not null default 0, title text, merged_head text, merged_base_ref text,
  primary key (project_id, pr));
CREATE TABLE sandbox_intervals (
  id integer primary key, job_id integer not null references jobs(id) on delete cascade,
  ready_ms integer not null, elapsed_ms integer
);
CREATE TABLE slots (
  id integer primary key, project_id integer not null references projects(id), sandbox_id text not null,
  job_id integer, bundle integer not null default 0, fork integer not null default 0);
CREATE TABLE ratings (
  user_id integer not null references users(id), run_id integer not null references runs(id), item text not null,
  rating text, note text, updated text not null,
  primary key (user_id, run_id, item));
CREATE TABLE api_tokens (
  id integer primary key, user_id integer not null references users(id), name text not null,
  hash text not null unique, hint text not null, created text not null, last_used text, client text, refresh_hash text, expires text, family text, setup integer not null default 0, oauth_scope text);
CREATE TABLE oauth_grants (
  hash text primary key, user_id integer not null references users(id) on delete cascade,
  client text not null, name text not null, redirect text not null, challenge text not null, expires integer not null, scope text not null default 'read write');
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
CREATE TABLE orchestrator_beats (
    instance text primary key, value text not null, stamp text not null default (lower(hex(randomblob(16))))
);
CREATE TABLE run_spans (
  id integer primary key, run_id integer not null references runs(id) on delete cascade,
  attempt integer not null, phase text not null, detail text, source_key text,
  started integer, ended integer, elapsed_ms integer, outcome text, cache text,
  unique(run_id,attempt,source_key));
CREATE TABLE run_clocks (
  run_id integer primary key references runs(id) on delete cascade, pushed integer, published integer, logged integer);
CREATE TRIGGER ignore_duplicate_run_job before insert on jobs
  when new.kind = 'run' and new.run_id is not null
    and exists (select 1 from jobs where run_id = new.run_id and kind = 'run')
  begin select raise(ignore); end;
CREATE TRIGGER advance_pr_run_generation after insert on runs begin
  insert into pr_run_generations (project_id, pr, generation) values (new.project_id, new.pr, 1)
  on conflict (project_id, pr) do update set generation = generation + 1;
end;
CREATE TRIGGER orchestrator_beat_insert after insert on settings when new.key = 'orchestrator'
begin
    insert into orchestrator_beats (instance, value)
    values (coalesce(json_extract(case when json_valid(new.value) then new.value end, '$.instance'), 'legacy'), new.value)
    on conflict(instance) do update set value = excluded.value, stamp = excluded.stamp;
end;
CREATE TRIGGER orchestrator_beat_update after update of value on settings when new.key = 'orchestrator'
begin
    insert into orchestrator_beats (instance, value)
    values (coalesce(json_extract(case when json_valid(new.value) then new.value end, '$.instance'), 'legacy'), new.value)
    on conflict(instance) do update set value = excluded.value, stamp = excluded.stamp;
end;
CREATE TRIGGER span_published after update of ended on run_spans
when new.phase='Publish check' and new.detail='Tester verdict' and new.outcome='ok' begin
  insert into run_clocks(run_id,published) values(new.run_id,new.ended)
  on conflict(run_id) do update set published=coalesce(published,excluded.published);
end;
CREATE TRIGGER stamp_webhook_created after insert on webhook_deliveries
      when new.created = ''
      begin
        update webhook_deliveries set created = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where id = new.id;
      end;
CREATE TRIGGER consume_lite_setup after update of recipe on projects
      when new.source is not null and new.setup_request_by is not null and new.recipe is not null
      begin update projects set setup_request_by = null where id = new.id; end;
CREATE TRIGGER publish_final_run after update of status on runs
      when old.status != new.status and new.status in ('done', 'failed', 'cancelled')
        and new.branch is null
      begin
        insert into run_publications (run_id, revision) values (new.id, 1)
          on conflict(run_id) do update set
            revision = revision + 1,
            tries = case when due = '9999' then 0 else tries end,
            error = case when due = '9999' then null else error end,
            due = case when due = '9999' then '' else due end;
      end;
CREATE TRIGGER queue_ci_skip_check after update of status on runs
      when old.status != new.status and new.status = 'done' and new.outcome = 'SKIP' and new.verdict is null
        and new.branch is null and new.check_run_id is not null
        and (new.error glob 'the PR''s other checks failed first*' or new.error glob 'could not read the PR''s other checks*')
      begin
        insert into run_check_writes (run_id, check_id) values (new.id, new.check_run_id) on conflict do nothing;
      end;
CREATE INDEX sign_in_starts_user on sign_in_starts(user_id, at);
CREATE INDEX runs_project on runs(project_id, id);
CREATE INDEX runs_open on runs(project_id, pr, id) where status != 'cancelled';
CREATE INDEX runs_active on runs(status) where status in ('queued', 'running');
CREATE INDEX jobs_status on jobs(status, id);
CREATE INDEX jobs_run on jobs(run_id);
CREATE INDEX webhook_due on webhook_deliveries(due) where due is not null;
CREATE INDEX sandbox_intervals_job on sandbox_intervals(job_id);
CREATE INDEX oauth_grants_expires on oauth_grants(expires);
CREATE INDEX releases_project on releases(project_id, id);
CREATE INDEX spans_run on run_spans(run_id,started);
CREATE INDEX webhook_retention on webhook_deliveries(created) where due is null;
CREATE UNIQUE INDEX webhook_body_hash on webhook_deliveries(body_hash) where body_hash is not null;
CREATE UNIQUE INDEX api_tokens_refresh on api_tokens(refresh_hash);
COMMIT;
