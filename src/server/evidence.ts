import { createHmac } from "node:crypto";
import { outputFilter } from "../verify/output.ts";
import type { Db, Run } from "./db.ts";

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

function collectProjectSecrets(db: Db, projectId: number, open: (sealed: string) => string): string[] | null {
  const owner = db.sql.prepare(`select u.id, u.codex_auth, u.grok_auth, u.claude_key, u.grok_key, u.copilot_key, u.openrouter_key
    from projects p join users u on u.id=p.owner_id where p.id=?`).get(projectId);
  if (!owner) return null;
  const values: string[] = [];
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
  for (const row of db.sql.prepare("select project_id, name, sealed from project_access where project_id=?").all(projectId)) {
    const value = readable(`project access ${String(row.name)} of project ${String(row.project_id)}`, () => open(String(row.sealed)));
    if (value !== undefined) values.push(value);
  }
  return values;
}

function collectJobSteps(db: Db, sql: string, param: number, open: (sealed: string) => string): string[] {
  if (!db.sql.prepare("select 1 from sqlite_master where type='table' and name='job_steps'").get()) return [];
  const values: string[] = [];
  for (const row of db.sql.prepare(sql).all(param)) {
    const list = readable(`job ${String(row.job_id)} ${String(row.key)}`, () => JSON.parse(open(String(row.result))) as unknown);
    if (Array.isArray(list)) values.push(...list.filter((value): value is string => typeof value === "string"));
  }
  return values;
}

export function projectEvidenceFilter(db: Db, projectId: number, open?: (sealed: string) => string, jobId?: number) {
  if (!open) return outputFilter();
  const values = collectProjectSecrets(db, projectId, open);
  if (!values) return outputFilter();
  values.push(
    ...collectJobSteps(
      db,
      jobId !== undefined
        ? "select job_id, key, result from job_steps where job_id=? and (key='output.credentials' or key glob 'output.checkout.*')"
        : "select s.job_id, s.key, s.result from job_steps s join jobs j on j.id=s.job_id where j.project_id=? and (s.key='output.credentials' or s.key glob 'output.checkout.*')",
      jobId ?? projectId,
      open,
    ),
  );
  const seed = db.evidenceSeed && `${db.evidenceSeed}:${jobId ?? `project:${projectId}`}`;
  return outputFilter(values, seed);
}

const media = /\.(png|jpe?g|gif|webp|mp4|webm)$/i;
const mediaId = (run: Run, name: string) => createHmac("sha256", run.token).update(name).digest("hex");

/** Keep the exact links GitHub accepted, without copying potentially sensitive names into the index.
 * Use the filter that rendered the report, even if a project key changed during the request. */
export function rememberProofLinks(db: Db, run: Run, body: string, filter: (text: string) => string) {
  const links = new Set<string>();
  for (const [, token, name] of body.slice(0, 60_000).matchAll(/\/proof\/([0-9a-f]{32})\/([a-zA-Z0-9._-]+)/g)) {
    if (token === run.token && name && media.test(name)) links.add(name);
  }
  if (!links.size) return;
  const ids = new Map<string, string>();
  for (const file of JSON.parse(run.files) as string[]) {
    if (!media.test(file)) continue;
    const name = filter(file);
    if (links.has(name)) ids.set(mediaId(run, name), mediaId(run, file));
  }
  db.write(() => {
    const insert = db.sql.prepare("insert into run_proof_links (run_id, link_id, file_id) values (?, ?, ?) on conflict do nothing");
    for (const [link, file] of ids) insert.run(run.id, link, file);
  });
}

export function previousMediaName(db: Db, run: Run, files: string[], requested: string) {
  if (!media.test(requested)) return;
  const link = db.sql.prepare("select file_id from run_proof_links where run_id=? and link_id=?").get(run.id, mediaId(run, requested));
  if (link) return files.find((name) => mediaId(run, name) === link.file_id);
}

export function evidenceFilter(db: Db, run: number, open?: (sealed: string) => string) {
  if (!open) return outputFilter();
  const row = db.sql.prepare("select project_id, files from runs where id=?").get(run);
  if (!row) return outputFilter();
  const values = collectProjectSecrets(db, Number(row.project_id), open);
  if (!values) return outputFilter();
  values.push(...collectJobSteps(db, "select s.job_id, s.key, s.result from job_steps s join jobs j on j.id=s.job_id where j.run_id=? and (s.key='output.credentials' or s.key glob 'output.checkout.*')", run, open));
  const seed = db.evidenceSeed && `${db.evidenceSeed}:${db.jobOfRun(run)?.id ?? run}`;
  const filter = outputFilter(values, seed);
  const names = new Set(JSON.parse(String(row.files ?? "[]")) as string[]);
  const aliases = new Map<string, string>();
  // Replace base-a.png before a.png so each link uses its own file's alias.
  for (const name of [...names].sort((a, b) => b.length - a.length)) {
    if (filter(name) === name) continue;
    const extension = /\.(png|jpe?g|gif|webp|mp4|webm|jsonl?|txt|log)$/i.exec(name)?.[0] ?? "";
    const tag = createHmac("sha256", seed ?? String(run)).update(name).digest("hex").slice(0, 24);
    let alias = `proof-${tag}${extension}`;
    while (names.has(alias)) alias = "proof-" + alias;
    aliases.set(name, alias);
  }
  return (text: string) => {
    for (const [name, alias] of aliases) text = text.replaceAll(name, alias);
    return filter(text);
  };
}
