import { now } from "./db.js";
/** Often enough to catch a missed webhook the same day, rare enough to cost one GitHub call per open PR. */
const EVERY = 6 * 3600_000;
const logError = (at, err) => console.error(JSON.stringify({ level: "error", at, message: err.message }));
/** Records whether the PR is merged, closed or open, as GitHub has it now. */
export function recordPrState(db, projectId, pr) {
    db.setPrClosed(projectId, pr.number, pr.state === "open" ? null : { at: pr.closed_at ?? now(), merged: !!pr.merged, title: pr.title ?? null });
}
/**
 * Asks GitHub about every PR with runs that gespann still counts as open, and marks the merged and
 * closed ones. The webhook marks them as they close; this finds the ones closed before gespann
 * stored that, or while the server was down. Returns how many it marked.
 */
export async function syncClosedPrs(d) {
    let marked = 0;
    for (const p of d.db.openPrsWithRuns()) {
        const pr = await d
            .github()
            .pull(p.installation_id, p.repo, p.pr)
            .catch((err) => (logError(`pr sync ${p.repo}#${p.pr}`, err), null));
        if (!pr || pr.state === "open")
            continue;
        recordPrState(d.db, p.project_id, pr);
        marked++;
    }
    return marked;
}
/** Syncs half a minute after start, then every six hours. */
export function startPrSync(d) {
    const sync = () => void syncClosedPrs(d).catch((err) => logError("pr sync", err));
    setTimeout(sync, 30_000).unref();
    setInterval(sync, EVERY).unref();
}
