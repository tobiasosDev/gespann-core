import { type Dir, lstatSync, opendirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "./db.ts";
import { now } from "./db.ts";
import { sameRepository } from "./fork.ts";
import type { Github } from "./github.ts";
import { MAX_IMAGES, TRACKER_INPUTS } from "./references.ts";

/** Screenshots and recordings; verdict.json and other data files stay. */
const MEDIA = /\.(png|jpe?g|gif|webp|mp4|webm)$/i;
const DAY = 86_400_000;
/** Often enough for a limit counted in days, rare enough to cost one GitHub call per kept PR a few times a day. */
const EVERY = 6 * 3600_000;

export interface MediaSweepDeps {
  db: Db;
  github: () => Github;
  dataDir: string;
  /** Days after a PR closed unmerged until its runs' media go; null keeps them. */
  days: number | null;
  /** Days after a PR was merged until its runs' media go; null keeps them. Longer, for release notes. */
  mergedDays: number | null;
  now?: () => number;
}

function mediaIn(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && MEDIA.test(entry.name))
      .map((entry) => entry.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

const logError = (at: string, err: Error) => console.error(JSON.stringify({ level: "error", at, message: err.message }));

/** Temporary inputs have no entry in the published file list. Remove both current and older paths. */
export function removeTrackerInputs(dataDir: string, runId: number): void {
  const dir = join(dataDir, "runs", String(runId));
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  rmSync(join(dir, TRACKER_INPUTS), { recursive: true, force: true });
  for (let n = 1; n <= MAX_IMAGES; n++) {
    for (const ext of ["png", "jpg", "gif", "webp"]) rmSync(join(dir, `private-reference-${n}.${ext}`), { force: true });
  }
}

/** Scans a bounded batch each tick, keeping its place until all run directories have been visited. */
export function privateInputSweep(d: Pick<MediaSweepDeps, "db" | "dataDir">): () => boolean {
  let scan: Dir | undefined;
  return () => {
    try {
      scan ??= opendirSync(join(d.dataDir, "runs"));
      for (let i = 0; i < 256; i++) {
        const entry = scan.readSync();
        if (!entry) {
          scan.closeSync();
          scan = undefined;
          return false;
        }
        if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
        const id = Number(entry.name);
        const run = d.db.run_(id);
        if (run?.status === "running" || run?.status === "queued") continue;
        try {
          removeTrackerInputs(d.dataDir, id);
        } catch (err) {
          logError(`tracker input sweep run ${id}`, err as Error);
        }
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") logError("tracker input sweep", err as Error);
      scan?.closeSync();
      scan = undefined;
      return false;
    }
  };
}

/** Deletes a single run's on-disk media files while keeping verdict.json and non-media files. */
export function clearRunMedia(db: Db, dataDir: string, run: { id: number; files: string }, reason: "superseded" | "closed" = "closed"): boolean {
  const dir = join(dataDir, "runs", String(run.id));
  const files = JSON.parse(run.files) as string[];
  const kept = files.filter((f) => !MEDIA.test(f));
  let onDisk: string[];
  try {
    onDisk = mediaIn(dir);
  } catch (err) {
    logError(`media sweep run ${run.id}`, err as Error);
    return false;
  }
  if (files.length === kept.length && !onDisk.length) return false;
  try {
    for (const f of onDisk) rmSync(join(dir, f), { force: true });
  } catch (err) {
    logError(`media sweep run ${run.id}`, err as Error);
    return false;
  }
  db.updateRun(run.id, { files: JSON.stringify(kept), media_cleared: now(), media_cleared_reason: reason });
  return true;
}

/**
 * Deletes screenshots and recordings of older runs on the same PR once a newer run reports a verdict,
 * keeping each older run's verdict intact while removing redundant proof media.
 */
export function sweepSupersededMedia(db: Db, dataDir: string, projectId: number, pr: number, keepRunId: number): number[] {
  const cleared: number[] = [];
  for (const run of db.priorRunsWithMedia(projectId, pr, keepRunId)) {
    if (clearRunMedia(db, dataDir, run, "superseded")) cleared.push(run.id);
  }
  return cleared;
}

/**
 * Deletes the screenshots and recordings of every PR that was merged more than `mergedDays` ago, or
 * closed unmerged more than `days` ago.
 * The run, its verdict and checks stay. GitHub says whether and when the PR closed, so PRs closed
 * before this ran, or while the server was down, are found too, and a reopened PR keeps its media.
 * Returns the ids of the runs it cleared.
 */
export async function sweepMedia(d: MediaSweepDeps): Promise<number[]> {
  const at = (d.now ?? Date.now)();
  const byPr = new Map<string, (ReturnType<Db["runsForMediaSweep"]>[number] & { dir: string; kept: string[] })[]>();
  for (const run of d.db.runsForMediaSweep()) {
    const dir = join(d.dataDir, "runs", String(run.id));
    const files = JSON.parse(run.files) as string[];
    const kept = files.filter((f) => !MEDIA.test(f));
    try {
      if (files.length === kept.length && !mediaIn(dir).length) continue;
    } catch (err) {
      logError(`media sweep run ${run.id}`, err as Error);
      continue;
    }
    const key = `${run.project_id}#${run.pr}`;
    const candidate = { ...run, dir, kept };
    const group = byPr.get(key);
    if (group) group.push(candidate);
    else byPr.set(key, [candidate]);
  }
  const cleared: number[] = [];
  for (const runs of byPr.values()) {
    const first = runs[0]!;
    const pr = await d
      .github()
      .pull(first.installation_id, first.repo, first.pr)
      .catch((err: Error) => (logError(`media sweep ${first.repo}#${first.pr}`, err), null));
    if (!pr || !sameRepository(first, pr) || pr.state !== "closed" || !pr.closed_at) continue;
    const days = pr.merged ? d.mergedDays : d.days;
    const closedAt = Date.parse(pr.closed_at);
    if (days === null || !Number.isFinite(closedAt) || closedAt > at - days * DAY) continue;
    for (const run of runs) {
      // Files first: a run whose files could not all be removed is tried again by the next sweep.
      try {
        for (const f of mediaIn(run.dir)) rmSync(join(run.dir, f), { force: true });
      } catch (err) {
        logError(`media sweep run ${run.id}`, err as Error);
        continue;
      }
      d.db.updateRun(run.id, { files: JSON.stringify(run.kept), media_cleared: now(), media_cleared_reason: "closed" });
      cleared.push(run.id);
    }
  }
  return cleared;
}

/** Schedules the tracker-input sweep independently of the closed-PR media retention limits. */
export function startMediaSweep(d: MediaSweepDeps): void {
  const privateBatch = privateInputSweep(d);
  const sweepInputs = () => {
    setTimeout(sweepInputs, privateBatch() ? 60_000 : EVERY).unref();
  };
  setTimeout(sweepInputs, 60_000).unref();
  if (d.days === null && d.mergedDays === null) return;
  const sweep = () =>
    void sweepMedia(d).then(
      (ids) => ids.length && console.log(JSON.stringify({ level: "info", message: `deleted the screenshots and recordings of ${ids.length} runs whose PR was merged more than ${d.mergedDays ?? "∞"} or closed more than ${d.days ?? "∞"} days ago` })),
      (err: Error) => logError("media sweep", err),
    );
  setTimeout(sweep, 60_000).unref();
  setInterval(sweep, EVERY).unref();
}
