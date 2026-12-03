import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const mediaPulls = [
  { number: 54, title: "Unpublished media before PR closure", replacement: false },
  { number: 55, title: "Closure from a replacement repository", replacement: true },
];
const mediaFiles = ["private-reference-1.png", "partial-proof.png"];

export function mediaFixture(db, dataDir, project, commits, png) {
  const latest = (number) => db.runsOfPrs(project.id, [number]).at(-1);
  const path = (id) => join(dataDir, "runs", String(id));
  return {
    seed(pull) {
      if (latest(pull.number)) return;
      const at = new Date(Date.now() - 30 * 86_400_000).toISOString();
      const row = db.sql.prepare(`insert into runs
        (project_id, pr, title, head, base, base_ref, status, token, files, created, started, finished)
        values (?, ?, ?, ?, ?, 'main', 'cancelled', ?, ?, ?, ?, ?)`)
        .run(project.id, pull.number, pull.title, commits.head, commits.base, randomBytes(16).toString("hex"), pull.replacement ? '["partial-proof.png"]' : "[]", at, at, at);
      const dir = path(row.lastInsertRowid);
      mkdirSync(dir, { recursive: true });
      for (const name of pull.replacement ? mediaFiles.slice(1) : mediaFiles) copyFileSync(png, join(dir, name));
    },
    describe(number) {
      const run = latest(number);
      if (!run) return null;
      return { id: run.id, files: mediaFiles.filter((name) => existsSync(join(path(run.id), name))) };
    },
  };
}
