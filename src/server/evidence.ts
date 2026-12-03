import { createHmac } from "node:crypto";
import { outputFilter } from "../verify/output.ts";
import type { Db } from "./db.ts";

export function evidenceFilter(db: Db, run: number, open?: (sealed: string) => string) {
  if (!open) return outputFilter();
  const values: string[] = [];
  const owner = db.sql.prepare(`select u.codex_auth, u.grok_auth, u.claude_key, u.grok_key, u.copilot_key, u.openrouter_key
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
    if (name.endsWith("_auth")) collect(JSON.parse(open(field)));
    else values.push(open(field));
  }
  for (const row of db.sql.prepare("select sealed from project_access where project_id=(select project_id from runs where id=?)").all(run)) {
    values.push(open(String(row.sealed)));
  }
  if (db.sql.prepare("select 1 from sqlite_master where type='table' and name='job_steps'").get()) {
    for (const row of db.sql.prepare("select s.result from job_steps s join jobs j on j.id=s.job_id where j.run_id=? and (s.key='output.credentials' or s.key glob 'output.checkout.*')").all(run)) {
      values.push(...JSON.parse(open(String(row.result))) as string[]);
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
