import { createHmac } from "node:crypto";
import { outputFilter } from "../verify/output.ts";
import type { Db } from "./db.ts";

// eslint-disable-next-line no-restricted-syntax -- lock: only keeps a log line from repeating; losing it logs the line once more
const reported = new Set<string>();

/**
 * One stored value that cannot be opened (or is not the JSON its writer stores) must not take a page,
 * a comment or a log down with it: the server's start check (rotate-secrets.ts) already refuses such a
 * value, so this only covers one written later or by hand. The filter goes on without it, as it did
 * before the server filtered stored values; the server log names the value once.
 */
function readable<T>(what: string, read: () => T): T | undefined {
  try {
    return read();
  } catch {
    if (!reported.has(what) && reported.size < 1000) {
      reported.add(what);
      console.error(JSON.stringify({ level: "warn", at: "evidence filter", stored: what, message: "This stored credential could not be opened, so run evidence is not checked for it. Store or connect it again, or start the server with the SESSION_SECRET (or SESSION_SECRET_PREVIOUS) that sealed it." }));
    }
    return undefined;
  }
}

export function evidenceFilter(db: Db, run: number, open?: (sealed: string) => string) {
  if (!open) return outputFilter();
  const values: string[] = [];
  const owner = db.sql.prepare(`select u.id, u.codex_auth, u.grok_auth, u.claude_key, u.grok_key, u.copilot_key, u.openrouter_key
    from runs r join projects p on p.id=r.project_id join users u on u.id=p.owner_id where r.id=?`).get(run);
  if (!owner) return outputFilter();
  function collect(entry: unknown) {
    if (entry && typeof entry === "object") for (const [name, field] of Object.entries(entry)) {
      if (typeof field === "string" && /^(?:key|access_token|refresh_token|id_token|OPENAI_API_KEY)$/i.test(name)) values.push(field);
      else collect(field);
    }
  }
  // Legacy workers have no journal. Limit their fallback to the run's own project and owner.
  for (const [name, field] of Object.entries(owner)) {
    if (typeof field !== "string") continue;
    const what = `${name} of user ${String(owner.id)}`;
    if (name.endsWith("_auth")) collect(readable(what, () => JSON.parse(open(field)) as unknown));
    else {
      const value = readable(what, () => open(field));
      if (value !== undefined) values.push(value);
    }
  }
  for (const row of db.sql.prepare("select project_id, name, sealed from project_access where project_id=(select project_id from runs where id=?)").all(run)) {
    const value = readable(`project access ${String(row.name)} of project ${String(row.project_id)}`, () => open(String(row.sealed)));
    if (value !== undefined) values.push(value);
  }
  if (db.sql.prepare("select 1 from sqlite_master where type='table' and name='job_steps'").get()) {
    for (const row of db.sql.prepare("select s.job_id, s.key, s.result from job_steps s join jobs j on j.id=s.job_id where j.run_id=? and (s.key='output.credentials' or s.key glob 'output.checkout.*')").all(run)) {
      const list = readable(`job ${String(row.job_id)} ${String(row.key)}`, () => JSON.parse(open(String(row.result))) as unknown);
      if (Array.isArray(list)) values.push(...list.filter((value): value is string => typeof value === "string"));
    }
  }
  const seed = db.evidenceSeed && `${db.evidenceSeed}:${db.jobOfRun(run)?.id ?? run}`;
  const filter = outputFilter(values, seed);
  const row = db.sql.prepare("select files from runs where id=?").get(run);
  const names = JSON.parse(String(row?.files ?? "[]")) as string[];
  const aliases = new Map<string, string>();
  for (const name of names) {
    if (filter(name) === name) continue;
    const extension = /\.(png|jpe?g|gif|webp|mp4|webm|jsonl?|txt|log)$/i.exec(name)?.[0] ?? "";
    const tag = createHmac("sha256", seed ?? String(run)).update(name).digest("hex").slice(0, 24);
    let alias = `proof-${tag}${extension}`;
    while (names.includes(alias)) alias = "proof-" + alias;
    aliases.set(name, alias);
  }
  return (text: string) => {
    for (const [name, alias] of aliases) text = text.replaceAll(name, alias);
    return filter(text);
  };
}
