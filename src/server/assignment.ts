import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Db } from "./db.ts";

/** The body hash a proof carries as its fifth element: lowercase hex SHA-256 of the exact raw body bytes. */
export const bodyHash = (body: Uint8Array | string): string => createHash("sha256").update(body).digest("hex");

/**
 * The assignment a worker's `x-gespann-assignment` proof names, when it is valid for this request. The payload is
 * `[assignment, until, method, target]` from an older worker, or with a fifth element, `bodyHash` of the raw body,
 * which must then match `body`.
 */
export function workerAssignment(header: string | undefined, secret: string, token: string, method: string, target: string, body = bodyHash("")): unknown[] | null {
  if (!header || header.length > 8192) return null;
  const [payload, tag, extra] = header.split(".");
  if (!payload || !tag || extra !== undefined || !/^[0-9a-f]{64}$/.test(tag)) return null;
  const signature = createHmac("sha256", secret).update(`gespann-request-v1:${token}:${payload}`).digest();
  if (!timingSafeEqual(signature, Buffer.from(tag, "hex"))) return null;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (!Array.isArray(decoded) || decoded.length < 4 || decoded.length > 5) return null;
    const [assignment, until, verb, path, signedBody] = decoded as unknown[];
    // The fifth element binds the body: a proof seen in transit cannot carry another request body.
    if (signedBody !== undefined && signedBody !== body) return null;
    const now = Math.floor(Date.now() / 1000);
    return Array.isArray(assignment) && Number.isSafeInteger(until) && (until as number) >= now && (until as number) <= now + 30 && verb === method && path === target ? assignment : null;
  } catch {
    return null;
  }
}

export function assignedRoute(db: Db, assignment: unknown[] | null, path: string): boolean {
  if (!assignment) return false;
  const [kind, id, owner, restarts] = assignment;
  if (typeof id !== "number" || !Number.isSafeInteger(id)) return false;
  if (kind === "outbox") {
    const row = db.sql.prepare("select kind, payload from outbox where id = ? and done is null and parked is null").get(id);
    if (!row) return false;
    const event = JSON.parse(String(row.payload)) as { runId?: number; jobId?: number };
    return (row.kind === "report" && path === `/internal/runs/${event.runId}/report`) ||
      (row.kind === "ended" && path === `/internal/jobs/${event.jobId}/ended`) ||
      (row.kind === "sandbox_ready" && path === `/internal/jobs/${event.jobId}/sandbox-ready`);
  }
  if (kind !== "job" || typeof owner !== "string" || typeof restarts !== "number") return false;
  const job = db.sql.prepare("select project_id, run_id from jobs where id=? and owner=? and restarts=? and status='running' and heartbeat>=?").get(id, owner, restarts, new Date(Date.now() - 60_000).toISOString());
  if (!job) return false;
  return path.startsWith(`/internal/jobs/${id}/`) || path.startsWith(`/internal/projects/${job.project_id}/`) ||
    (job.run_id !== null && path.startsWith(`/internal/runs/${job.run_id}/`)) || path === "/internal/git-token/revoke";
}
