import { KEY_AGENTS } from "./agentkeys.ts";
import type { Config } from "./config.ts";
import { Db } from "./db.ts";
import { open, seal } from "./openrouter.ts";

export const APP_SECRETS = ["privateKey", "webhookSecret", "clientSecret"] as const;

const USER_SECRETS = [
  "codex_auth", "grok_auth", "openrouter_key", "github_token", "linear_key", "jira_token",
  ...KEY_AGENTS.map((agent) => `${agent}_key`),
];

const KEY_CHECK = "session_secret_check";
const REVOCATION = "browser_session_revocation_id";
const CHECK_TEXT = "gespann instance secret";

export function openStoredSecret(config: Pick<Config, "sessionSecret" | "previousSessionSecret">, sealed: string): string {
  try {
    return open(config.sessionSecret, sealed);
  } catch (error) {
    if (!config.previousSessionSecret) throw error;
    return open(config.previousSessionSecret, sealed);
  }
}

const IN_PROGRESS = "secret_rotation_in_progress";

function rewrap(config: Config, source: string, value: string): string | null {
  try {
    open(config.sessionSecret, value);
    return null;
  } catch {
    if (config.previousSessionSecret) {
      try {
        return seal(config.sessionSecret, open(config.previousSessionSecret, value));
      } catch { /* Report the field only. */ }
    }
    throw new Error(`Could not open stored credentials (${source}). Restore the matching SESSION_SECRET or SESSION_SECRET_PREVIOUS. For an overridden GitHub App field, replace its stored value before migration.`);
  }
}

// Tables and columns come only from the fixed schema below. The maintenance connection
// retains SQLite's exclusive lock across commits, including the final verification pass.
function batches(db: Db, table: string, column: string, condition: string, change: (value: string) => string | null, write: boolean, preflight = false): number {
  const select = db.sql.prepare(`select rowid as cursor, ${column} as value from ${table} where rowid > ? and ${condition} order by rowid limit 64`);
  const update = db.sql.prepare(`update ${table} set ${column} = ? where rowid = ?`);
  let cursor = 0;
  let changed = 0;
  for (;;) {
    const rows = select.all(cursor) as { cursor: number; value: string }[];
    if (!rows.length) return changed;
    if (write) db.sql.exec("begin immediate");
    try {
      for (const row of rows) {
        cursor = row.cursor;
        const replacement = change(row.value);
        if (replacement !== null) {
          if (preflight) continue;
          if (!write) throw new Error("Stored credentials require offline migration. Stop the services and run gespann rotate-secrets.");
          changed += Number(update.run(replacement, cursor).changes);
        }
      }
      if (write) db.sql.exec("commit");
    } catch (error) {
      if (write) db.sql.exec("rollback");
      throw error;
    }
  }
}

function scan(config: Config, db: Db, write: boolean, overrides: boolean, preflight = false): number {
  let changed = 0;
  for (const col of USER_SECRETS) {
    changed += batches(db, "users", col, `${col} is not null`, (v) => rewrap(config, col, v), write, preflight);
  }
  changed += batches(db, "project_access", "sealed", "1", (v) => rewrap(config, "project access", v), write, preflight);
  for (const col of ["url", "secret"]) changed += batches(db, "project_webhooks", col, "1", (v) => rewrap(config, `project webhook ${col}`, v), write, preflight);
  if (db.sql.prepare("select 1 from sqlite_master where type = 'table' and name = 'job_steps'").get()) {
    // Older workers kept plain JSON arrays. Only active, sealed tester plans need rewrapping.
    changed += batches(db, "job_steps", "result", "key glob 'a[0-9]*.tester.plans' and substr(result, 1, 1) != '['", (v) => rewrap(config, "observed tester plan", v), write, preflight);
    changed += batches(db, "job_steps", "result", "(key = 'output.credentials' or key glob 'output.checkout.*')", (v) => rewrap(config, "active job output filter", v), write, preflight);
  }
  // The orchestrator's model relay grants (one per relayed step): a revoked grant keeps '' in both columns.
  if (db.sql.prepare("select 1 from sqlite_master where type = 'table' and name = 'model_grants'").get()) {
    for (const col of ["credential", "sealed_token"]) {
      changed += batches(db, "model_grants", col, `${col} != ''`, (v) => rewrap(config, "model relay grant", v), write, preflight);
    }
  }
  return changed + batches(db, "settings", "value", "key = 'github_app'", (v) => {
    const app = JSON.parse(v) as { sealed?: boolean } & Partial<Record<typeof APP_SECRETS[number], string>>;
    if (!app.sealed) return null;
    let modified = false;
    for (const field of APP_SECRETS) {
      const value = app[field];
      if (!value || (overrides && config.github[field])) continue;
      const replacement = rewrap(config, `GitHub App ${field}`, value);
      if (replacement) {
        app[field] = replacement;
        modified = true;
      }
    }
    return modified ? JSON.stringify(app) : null;
  }, write, preflight);
}

export function validateStoredSecrets(config: Config, db: Db): void {
  if (db.setting(IN_PROGRESS)) throw new Error("Resume the interrupted migration with gespann rotate-secrets before restarting.");
  const check = db.setting(KEY_CHECK);
  if (check) {
    if (rewrap(config, "instance key check", check)) throw new Error("Run gespann rotate-secrets offline before changing the active SESSION_SECRET.");
  } else if (config.previousSessionSecret && config.previousSessionSecret !== config.sessionSecret) {
    throw new Error("Run gespann rotate-secrets offline before changing the active SESSION_SECRET.");
  }
  scan(config, db, false, true);
}

export function migrateSecrets(config: Config): number {
  const db = new Db(config.dbPath, { exclusive: true });
  try {
    const check = db.setting(KEY_CHECK);
    if (check) rewrap(config, "instance key check", check);
    scan(config, db, false, false, true);
    db.setSetting(IN_PROGRESS, "1");
    const changed = scan(config, db, true, false);
    scan({ ...config, previousSessionSecret: undefined }, db, false, false);
    db.sql.exec("begin immediate");
    const revoke = config.browserSessionRevocationId;
    if (revoke && db.setting(REVOCATION) !== revoke) {
      db.sql.exec("delete from sessions; delete from oauth_grants; delete from api_tokens where client is not null");
      db.setSetting(REVOCATION, revoke);
    }
    db.setSetting(KEY_CHECK, seal(config.sessionSecret, CHECK_TEXT));
    db.sql.prepare("delete from settings where key = ?").run(IN_PROGRESS);
    db.sql.exec("commit");
    return changed;
  } finally {
    db.sql.close();
  }
}

/** Repair an overridden field online using the key the running replicas already share. */
export function repairGithubSecret(config: Config, field: string): void {
  const name = APP_SECRETS.find((key) => key === field);
  if (!name || !config.github[name]) throw new Error("Select an overridden GitHub App field: privateKey, webhookSecret or clientSecret.");
  const db = new Db(config.dbPath);
  try {
    db.sql.exec("begin immediate");
    validateStoredSecrets(config, db);
    const row = JSON.parse(db.setting("github_app") ?? "null");
    if (!row?.sealed) throw new Error("No encrypted GitHub App configuration is stored.");
    row[name] = seal(config.sessionSecret, config.github[name]!);
    db.setSetting("github_app", JSON.stringify(row));
    db.sql.exec("commit");
  } finally {
    db.sql.close();
  }
}
