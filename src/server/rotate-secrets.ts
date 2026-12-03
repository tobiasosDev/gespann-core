import { setImmediate } from "node:timers/promises";
import { KEY_AGENTS } from "./agentkeys.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { open, seal } from "./openrouter.ts";

export const APP_SECRETS = ["privateKey", "webhookSecret", "clientSecret"] as const;

const USER_SECRETS = [
  "codex_auth", "grok_auth", "openrouter_key", "github_token", "linear_key", "jira_token",
  ...KEY_AGENTS.map((agent) => `${agent}_key`),
];

const KEY_CHECK = "session_secret_check";
const REVOCATION = "browser_session_revocation_id";
const CHECK_TEXT = "gespann instance secret";

export function openStoredSecret(config: Config, sealed: string): string {
  try {
    return open(config.sessionSecret, sealed);
  } catch (error) {
    if (!config.previousSessionSecret) throw error;
    return open(config.previousSessionSecret, sealed);
  }
}

type Rotation = () => void;

function unreadable(source: string): Error {
  return new Error(`Could not open stored credentials (${source}). Restore the matching SESSION_SECRET or set SESSION_SECRET_PREVIOUS to the secret that encrypted them, then restart.`);
}

/** Validate stored credentials before listening. Compare-and-swap each row when migrating, so a
 * connection changed by a user or worker in the meantime keeps its latest credentials. */
export function prepareSecretRotation(config: Config, db: Db): () => Promise<number> {
  const work: Rotation[] = [];
  const needsRotation = (source: string, value: string): boolean => {
    try {
      open(config.sessionSecret, value);
      return false;
    } catch {
      try {
        if (config.previousSessionSecret) {
          open(config.previousSessionSecret, value);
          return true;
        }
      } catch {
        // Report the location without the ciphertext or key.
      }
      throw unreadable(source);
    }
  };
  const rewrap = (value: string) => seal(config.sessionSecret, openStoredSecret(config, value));
  const check = db.setting(KEY_CHECK);
  const rotateCheck = !!check && needsRotation("instance key check", check);

  for (const column of USER_SECRETS) {
    const rows = db.sql.prepare(`select id, ${column} value from users where ${column} is not null`)
      .all() as { id: number; value: string }[];
    const update = db.sql.prepare(`update users set ${column} = ? where id = ? and ${column} = ?`);
    for (const row of rows) {
      if (needsRotation(column, row.value)) work.push(() => { update.run(rewrap(row.value), row.id, row.value); });
    }
  }
  const keys = db.sql.prepare("select project_id, name, sealed from project_access").all() as {
    project_id: number; name: string; sealed: string;
  }[];
  const updateProject = db.sql.prepare("update project_access set sealed = ? where project_id = ? and name = ? and sealed = ?");
  for (const key of keys) {
    if (needsRotation("project access", key.sealed)) work.push(() => { updateProject.run(rewrap(key.sealed), key.project_id, key.name, key.sealed); });
  }
  if (db.sql.prepare("select 1 from sqlite_master where type = 'table' and name = 'job_steps'").get()) {
    const rows = db.sql.prepare("select job_id, result from job_steps where key = 'output.credentials'").all() as { job_id: number; result: string }[];
    const update = db.sql.prepare("update job_steps set result = ? where job_id = ? and key = 'output.credentials' and result = ?");
    for (const row of rows) {
      if (needsRotation("active job output filter", row.result)) work.push(() => { update.run(rewrap(row.result), row.job_id, row.result); });
    }
  }
  const github = db.setting("github_app");
  if (github) {
    const app = JSON.parse(github) as { sealed?: boolean } & Partial<Record<typeof APP_SECRETS[number], string>>;
    if (app.sealed) {
      const fields = APP_SECRETS.filter((field) => {
        const value = app[field];
        return !!value && needsRotation(`GitHub App ${field}`, value);
      });
      if (fields.length) work.push(() => {
        const next = { ...app };
        for (const field of fields) next[field] = rewrap(app[field] as string);
        db.sql.prepare("update settings set value = ? where key = 'github_app' and value = ?")
          .run(JSON.stringify(next), github);
      });
    }
  }

  db.sql.exec("begin immediate");
  try {
    if (!check || rotateCheck) {
      db.setSetting(KEY_CHECK, seal(config.sessionSecret, CHECK_TEXT));
    }
    const revocation = config.browserSessionRevocationId;
    if (revocation && db.setting(REVOCATION) !== revocation) {
      db.sql.exec("delete from sessions");
      db.setSetting(REVOCATION, revocation);
    }
    db.sql.exec("commit");
  } catch (error) {
    db.sql.exec("rollback");
    throw error;
  }

  return async () => {
    for (const [index, update] of work.entries()) {
      if (index % 32 === 0) await setImmediate();
      update();
    }
    return work.length;
  };
}
