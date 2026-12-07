import { ACCESS_FORMAT } from "../verify/access.ts";
import type { Db } from "./db.ts";

/**
 * Which key protocol the worker speaks (docs/self-host.md#upgrading). A worker from before the approved key
 * policy reads the project's keys itself and lets each pull request's recipe decide which it uses and where
 * they go. Its runs keep working exactly as before; the server marks them, shows it on the Setup page and
 * warns in its log at start-up and once a day while such a worker asks for runs.
 */
const OLD_SEEN = "access_worker_old_seen";
const NEW_SEEN = "access_worker_new_seen";
const WARNED = "access_worker_old_warned";
const DAY = 86_400_000;

/** What the run page and the Setup page say while an older worker hands the keys out. */
export const LEGACY_WORKER =
  "Key rules from the pull request still apply until the worker is upgraded: the worker that runs the tests is older than this server, so each pull request's own recipe decides which stored keys its run uses and where they go.";

const warning = () => JSON.stringify({ level: "warn", at: "access policy", message: `${LEGACY_WORKER} Upgrade the worker (orchestrator) to the server's release (docs/self-host.md#upgrading).` });

/** One run's context request: notes the worker's protocol and marks the run when the worker is older. */
export function noteWorker(db: Db, header: string | undefined, runId: number, warn: (line: string) => void = console.warn): void {
  const now = new Date();
  if (Number(header) >= ACCESS_FORMAT) {
    db.setSetting(NEW_SEEN, now.toISOString());
    return;
  }
  db.setSetting(OLD_SEEN, now.toISOString());
  // Once per run: a resumed job asks again.
  if (db.run_(runId)?.access_mode !== "legacy-worker") {
    db.updateRun(runId, { access_mode: "legacy-worker" });
    const job = db.jobOfRun(runId);
    if (job) db.appendLog(job.id, LEGACY_WORKER);
  }
  const warned = db.setting(WARNED);
  if (!warned || now.getTime() - Date.parse(warned) >= DAY) {
    db.setSetting(WARNED, now.toISOString());
    warn(warning());
  }
}

/** An older worker asked for a run within the last day, or after the last current one did. */
export function legacyWorker(db: Db, now = Date.now()): boolean {
  const old = db.setting(OLD_SEEN);
  if (!old) return false;
  const current = db.setting(NEW_SEEN);
  return !current || old > current || now - Date.parse(old) < DAY;
}

/** At start-up: the log says so when an older worker was the last to ask for runs. */
export function warnAtStart(db: Db, warn: (line: string) => void = console.warn): void {
  if (legacyWorker(db)) warn(warning());
}
