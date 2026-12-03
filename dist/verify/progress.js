/**
 * Live progress of a run, for the run page while it is still running. The orchestrator records when
 * each stage starts and merges what the tester writes to `progress.json` (orchestrator/src/verify.rs);
 * the UI only reads it.
 */
export const STAGES = ["sandbox", "copy", "read", "checks", "verdict"];
/** What the tester said it is doing: at most this many lines. */
export const TRAIL = 3;
export function parseProgress(raw) {
    if (!raw)
        return null;
    try {
        return JSON.parse(raw);
    }
    catch {
        return null;
    }
}
