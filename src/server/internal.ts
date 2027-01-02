import { isBranchCheck, withoutPullRequest } from "./branch-check.ts";
import { waitPhase } from "./timings.ts";
import { outputFilter } from "../verify/output.ts";
import { seal } from "./openrouter.ts";
import { openStoredSecret } from "./rotate-secrets.ts";
import { assignedRoute, bodyHash, workerAssignment } from "./assignment.ts";
import { managesAccess, PolicyUnavailable, projectAccessPolicy } from "./access-policy.ts";
import { noteWorker } from "./worker-protocol.ts";
import { ACCESS_FORMAT, ACCESS_FORMAT_HEADER } from "../verify/access.ts";
import { checkRunSnapshot, retryRunSnapshot, StaleRunSnapshot } from "./observations.ts";
import { readPrState } from "./pulls.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type { Context, Hono } from "hono";
import type { AppDeps, Env } from "./app.ts";
import { isLoopbackHostname } from "./config.ts";
import type { Db, OrchestratorBeat, Project, Run } from "./db.ts";
import { automaticTestAllowed, matchesPull, neutralizeObsoleteCheck, withPrLock } from "./gate.ts";
import { sameRepository } from "./fork.ts";
import { GithubError, isRateLimit, type LinkedIssue } from "./github.ts";
import { isWait, priorityFor } from "./extension.ts";
import { awaitChecks, CI_DECISION_PROTOCOL, ciDecision, ended, issuesText, pendingCheck, prContext, publishCiWait, publishRun, refusal } from "./jobs.ts";
import { type JiraAccess, jiraAuth, jiraIssues, type JiraNet, onJira } from "./jira.ts";
import { type ImageNet, type SavedImage, saveImages } from "./references.ts";
import { liteContext, writeBundle } from "./local.ts";
import { withGoal } from "../verify/prompt.ts";
import { removeTrackerInputs } from "./retention.ts";

/**
 * The internal API the orchestrator calls (docs/orchestrator.md): everything a job needs that talks
 * to GitHub or the server module. A lite project (`source` set) has no pull request: its answers
 * come from the database and the local repository, never from GitHub.
 */

/** The orchestrator's bearer token, derived from SESSION_SECRET so both sides know it without another secret. */
export function internalToken(sessionSecret: string): string {
  return createHash("sha256").update(`gespann-internal:${sessionSecret}`).digest("hex");
}

/** One sandbox provider of the orchestrator and whom it serves (`SANDBOX_PROVIDER_BY_USER`). */
export interface OrchestratorProvider {
  spec: string;
  kind: string;
  parallel: number;
  why: string;
  /** Lower-case GitHub logins this provider serves by name. */
  logins: string[];
  /** Serves everyone not named. */
  default: boolean;
  /** What its sandboxes run on; missing from orchestrators before macOS sandboxes (Linux). */
  platform?: "linux" | "macos";
  /**
   * Whether the orchestrator allows fork PRs on this provider. Missing from orchestrators before fork PRs (no).
   */
  forks?: boolean;
  /**
   * Configuration: the orchestrator relays its sandboxes' tester API keys, so they never go in (read only with
   * `relayVersion` 1). Missing from orchestrators before the relay.
   */
  relay?: boolean;
}

/** The provider that serves this user's projects on `platform`, as the orchestrator picks it (`Pool::index_for`). */
export function providerFor(s: OrchestratorState | null, login: string, platform: "linux" | "macos"): OrchestratorProvider | null {
  if (!s || !Array.isArray(s.providers)) return null;
  const l = login.toLowerCase();
  const on = s.providers.filter((x) => (x.platform ?? "linux") === platform);
  return on.find((x) => x.logins?.includes(l)) ?? on.find((x) => x.default) ?? null;
}

/** What the orchestrator writes to `settings.orchestrator` every 10 s. */
export interface OrchestratorState {
  /** The default provider's kind and size (null without one). */
  kind: string | null;
  parallel: number | null;
  why: string | null;
  /** Every provider; missing from orchestrators before several providers. */
  providers?: OrchestratorProvider[];
  /** 1: `relay` and `endpointKey` describe what the orchestrator is configured to do. Anything else: unknown. */
  relayVersion?: number;
  /** The instance's own Codex endpoint has a key; read with `relayVersion` 1. */
  endpointKey?: boolean;
  instance: string;
  /** Its last beat: an ISO time, or milliseconds since 1970. */
  beat: string | number;
}

/** Where a tester account is during a test, by this installation's configuration (not a run's record). */
export type SandboxPlace = "out" | "in" | "keyless" | "unknown";

export interface SandboxPlacement {
  /** "mixed": out on some platforms, in on others. */
  place: SandboxPlace | "mixed";
  /** Each sandbox platform that serves this user, and the place there. */
  platforms: { platform: "linux" | "macos"; place: SandboxPlace }[];
  /**
   * When the place rests on the orchestrator's heartbeat: milliseconds from this answer until that heartbeat
   * is too old. The page then says the installation has not said, also without a new answer.
   */
  expiresIn?: number;
}

/**
 * A worker that could still be present. Its last heartbeat was written no earlier than `written`
 * (unknown for rows already there when this server started).
 */
interface PresentBeat {
  state: OrchestratorState | null;
  written: number | undefined;
}

/** Date every instance by this server's monotonic clock. A heartbeat appeared between two looks. */
export class BeatWatch {
  private seen = new Map<string, PresentBeat & { stamp: string; observed: number }>();
  private lastLook: number | undefined;

  look(rows: OrchestratorBeat[], now: number, started = now): { present: PresentBeat[]; expired: OrchestratorBeat[] } {
    const seen = new Map<string, PresentBeat & { stamp: string; observed: number }>();
    const present: PresentBeat[] = [];
    const expired: OrchestratorBeat[] = [];
    for (const row of rows) {
      const before = this.seen.get(row.instance);
      const beat = before?.stamp === row.stamp ? before : {
        stamp: row.stamp, observed: now, written: this.lastLook, state: stateOf(row.value),
      };
      seen.set(row.instance, beat);
      // An uncertain or older worker can still prevent a promise until the latest it could have
      // written is outside the window. Positive claims expire from the earliest time it could have.
      if (now - beat.observed < PRESENT_MS) present.push(beat);
      else if (!row.latest) expired.push(row);
    }
    this.seen = seen;
    this.lastLook = started;
    return { present, expired };
  }
}

const beatWatches = new WeakMap<Db, BeatWatch>();
/** How often the server looks at the heartbeat; a look is also taken with every Settings answer. */
export const BEAT_LOOK_MS = 2_000;

export function readBeats(db: Db) {
  let watch = beatWatches.get(db);
  if (!watch) beatWatches.set(db, watch = new BeatWatch());
  const started = performance.now();
  const rows = db.orchestratorBeats();
  const now = performance.now();
  return { ...watch.look(rows, now, started), now };
}

/** Looks at the heartbeats now and every `BEAT_LOOK_MS` and discards expired rows. */
export function watchBeats(db: Db): void {
  const look = () => {
    const { expired } = readBeats(db);
    for (const row of expired) {
      try {
        db.forgetOrchestratorBeat(row);
      } catch (err) {
        console.warn("Could not remove an expired orchestrator heartbeat", err);
      }
    }
  };
  look();
  setInterval(look, BEAT_LOOK_MS).unref();
}

/**
 * Placement across every worker that may serve this user. A key stays out of a platform only if
 * every route to it relays the key. An unversioned or undated heartbeat makes key placement unknown.
 */
export function sandboxPlacement(beats: PresentBeat[], login: string, account: "key" | "other" | "endpoint", now: number): SandboxPlacement {
  let expiresIn = beats.length ? PRESENT_MS : 0;
  for (const { state, written } of beats) {
    const remaining = written === undefined || state?.relayVersion !== 1 ? 0 : written + PRESENT_MS - now;
    expiresIn = Math.min(expiresIn, remaining);
  }
  const keyless = account === "endpoint" && beats.some(({ state }) => state?.endpointKey === false);
  if (keyless && expiresIn > 0 && beats.every(({ state }) => state?.endpointKey === false)) {
    return { place: "keyless", platforms: [], expiresIn };
  }

  const platforms = (["linux", "macos"] as const).flatMap((platform) => {
    const routes = beats.map(({ state }) => providerFor(state, login, platform)).filter((p) => p !== null);
    if (!routes.length) return [];
    const place: SandboxPlace = account === "other" ? "in" :
      expiresIn <= 0 || keyless || routes.some((p) => typeof p.relay !== "boolean") ? "unknown" :
      routes.every((p) => p.relay) ? "out" : "in";
    return [{ platform, place }];
  });
  const places = new Set(platforms.map((p) => p.place));
  const only = places.size === 1 ? [...places][0] : undefined;
  const place = places.size === 0 || places.has("unknown") ? (account === "other" ? "in" : "unknown") : (only ?? "mixed");
  // A sign-in goes in whatever the orchestrator says; everything else lasts as long as its heartbeat.
  return account === "other" || place === "unknown" ? { place, platforms } : { place, platforms, expiresIn };
}

/** How many jobs at once the Linux sandbox provider of this user runs; null when none serves them or the orchestrator has not said. */
export function hostSizeFor(s: OrchestratorState | null, login: string): number | null {
  if (!s) return null;
  if (!Array.isArray(s.providers)) return typeof s.parallel === "number" ? s.parallel : null;
  const l = login.toLowerCase();
  const linux = s.providers.filter((x) => x.platform !== "macos");
  const p = linux.find((x) => x.logins?.includes(l)) ?? linux.find((x) => x.default);
  return p && typeof p.parallel === "number" ? p.parallel : null;
}

/** True when the orchestrator runs macOS sandboxes, so projects may choose macOS. */
export function servesMacos(s: OrchestratorState | null): boolean {
  return !!s && Array.isArray(s.providers) && s.providers.some((x) => x.platform === "macos");
}

/** Said when a person or their agent adds an iOS app where no Mac can build it. */
export const NO_MACOS = "this gespann has no Macs right now, so it cannot test iOS apps";

/** The orchestrator counts as present while its last beat is younger than this. */
export const PRESENT_MS = 60_000;

/** The orchestrator runs and lists its providers, but none serves this user: their jobs wait for an operator, not for an outage. */
export function unservedBy(s: OrchestratorState | null, login: string): boolean {
  return !!s && Array.isArray(s.providers) && hostSizeFor(s, login) === null;
}

export function orchestratorState(db: Db): OrchestratorState | null {
  return stateOf(db.setting("orchestrator") ?? null);
}

/** The stored heartbeat `raw`, read. */
export function stateOf(raw: string | null): OrchestratorState | null {
  try {
    const s = JSON.parse(raw ?? "null") as OrchestratorState | null;
    return s && typeof s === "object" ? s : null;
  } catch {
    return null;
  }
}

export function orchestratorPresent(db: Db, now = Date.now(), since = -Infinity): boolean {
  const s = orchestratorState(db);
  const beat = typeof s?.beat === "number" ? s.beat : Date.parse(String(s?.beat ?? ""));
  return Number.isFinite(beat) && beat >= since && now - beat < PRESENT_MS;
}

/**
 * A running job whose lease nobody renewed for this long: its orchestrator stopped beating it, and no other
 * orchestrator took it over (that happens after 60 s, orchestrator `STALE_SECS`).
 */
export const STUCK_LEASE_MS = 5 * 60_000;

/** The server's readiness: the database answers, an orchestrator beats, and no running job has a dead lease. */
export function serverReadiness(db: Db, now = Date.now()): { ok: boolean; database: boolean; orchestrator: boolean; jobs: boolean } {
  try {
    const orchestrator = orchestratorPresent(db, now);
    // Uses the jobs_status index; only running rows are read.
    const cutoff = new Date(now - STUCK_LEASE_MS).toISOString();
    const stuck = db.sql.prepare("select count(*) as n from jobs where status = 'running' and (heartbeat is null or heartbeat < ?)").get(cutoff) as { n: number };
    const jobs = stuck.n === 0;
    return { ok: orchestrator && jobs, database: true, orchestrator, jobs };
  } catch {
    return { ok: false, database: false, orchestrator: false, jobs: false };
  }
}

/** The project owner's Linear key, null without one, or an Error when the stored key no longer opens. */
function linearKeyOf(d: AppDeps, p: Project): string | Error | null {
  const sealed = d.db.linear(p.owner_id)?.linear_key;
  if (!sealed) return null;
  try {
    return openStoredSecret(d.config, sealed);
  } catch {
    return new Error("the Linear key cannot be opened with this SESSION_SECRET; connect Linear again in Settings");
  }
}

/** The project owner's Jira, null without one, or an Error when the stored token no longer opens. */
function jiraOf(d: AppDeps, p: Project): JiraAccess | Error | null {
  const j = d.db.jira(p.owner_id);
  if (!j?.jira_token || !j.jira_url) return null;
  try {
    return { url: j.jira_url, user: j.jira_user ?? "", token: openStoredSecret(d.config, j.jira_token) };
  } catch {
    return new Error("the Jira token cannot be opened with this SESSION_SECRET; connect Jira again in Settings");
  }
}

/**
 * A lite run's Jira issues, named like a PR names them: the key in the branch, in the summary's first
 * line, or after a closing word (`Fixes RAP-123`). Read with the local user's Jira from Settings.
 * When Jira does not answer, the tester judges from the summary alone and `unread` says why.
 */
async function liteIssues(d: AppDeps, p: Project, run: Run): Promise<{ issues: LinkedIssue[]; issuesMd: string; references: SavedImage[]; unread: string | null }> {
  const jira = jiraOf(d, p);
  if (!jira) return { issues: [], issuesMd: "", references: [], unread: null };
  const unread: string[] = [];
  const pull = { title: run.title ?? "", body: run.summary ?? "", head: { ref: run.branch ?? "", sha: run.head, repo: null } };
  const found = await (jira instanceof Error ? Promise.reject(jira) : jiraIssues(jira, pull, jiraNet(d), { local: true, unread })).catch((err: Error) => {
    unread.push(`Jira issue goals not checked: ${err.message.slice(0, 300)}`);
    return [];
  });
  const images = p.target_images === 0 ? [] : found.flatMap((i) => i.images ?? []);
  const saved = await saveImages(join(d.config.dataDir, "runs", String(run.id)), images, imageNet(d, null, jira));
  const issues = found.map(({ images: _, ...i }) => i);
  unread.push(...saved.failed.map((f) => `could not read ${f}`));
  return { issues, issuesMd: issuesText(issues), references: saved.images, unread: unread.join("; ") || null };
}

/** How this instance calls Jira. */
export function jiraNet(d: AppDeps): JiraNet {
  return { fetchImpl: d.fetch, allowPrivate: d.config.jiraAllowPrivate, lookup: d.lookup };
}

/** How images of the PR and its issues are read: a tracker's credentials go only to that tracker. */
function imageNet(d: AppDeps, linear: string | Error | null, jira: JiraAccess | Error | null): ImageNet {
  const key = typeof linear === "string" ? linear : null;
  const site = jira && !(jira instanceof Error) ? jira : null;
  return {
    fetchImpl: d.fetch,
    auth: (u, tracker) => (tracker === "linear" ? (key && u.origin === "https://uploads.linear.app" ? { Authorization: key } : undefined) : site && onJira(site, u) ? { Authorization: jiraAuth(site) } : undefined),
    privateOk: (u, tracker) => tracker === "jira" && !!site && !!d.config.jiraAllowPrivate && onJira(site, u),
  };
}

/** A screenshot of this gespann in an earlier comment or PR text is the tester's own proof, never a reference. */
function isOwnProof(baseUrl: string, u: URL): boolean {
  return u.origin === new URL(baseUrl).origin && u.pathname.startsWith("/proof/");
}

export function mountInternal(app: Hono<Env>, d: AppDeps): void {
  const { db, config } = d;
  /** The approved key policy of one run (docs/access.md#which-policy-a-run-uses). Throws PolicyUnavailable. */
  const policyOf = (found: { p: Project; run: Run }, signal: AbortSignal) => {
    db.settleFirstSetup(found.p.id);
    const p = db.project(found.p.id) ?? found.p;
    const { run } = found;
    const hold = db.hold(p.id, run.pr);
    // A manager approved this exact head's access list with the documented comment (app.ts onIssueComment).
    const head = !p.source && !run.fork && hold?.test_head === run.head && hold.access_owner !== null && managesAccess(db, p, hold.access_owner)
      ? { by: db.user(hold.access_owner)?.login ?? hold.test_by ?? "a project manager" }
      : null;
    return projectAccessPolicy(p, run, db.accessKeys(p.id).map((k) => k.name), head, d.github, config.liteRoot, (id) => db.user(id)?.login, (target) => db.pinAccessBase(run.id, target), `${config.baseUrl}/projects/${p.id}`, signal);
  };
  if (config.usesGeneratedSessionSecret) {
    app.use("/internal/*", async (c, next) => {
      // Check Host itself: the request URL and forwarded headers can come from a proxy.
      const host = c.req.header("host")?.toLowerCase().match(/^(\[[a-f0-9:.]+\]|[a-z0-9._-]+)(?::\d{1,5})?$/)?.[1];
      if (!host || !isLoopbackHostname(host)) return c.json({ error: "internal API host not allowed" }, 403);
      return next();
    });
  }
  const legacy = Buffer.from(`Bearer ${internalToken(config.sessionSecret)}`);
  const scoped = config.internalTokens;
  const control = scoped && Buffer.from(`Bearer ${scoped.control}`);
  const checkout = scoped && Buffer.from(`Bearer ${scoped.checkout}`);
  app.use("/internal/*", async (c, next) => {
    const got = Buffer.from(c.req.header("authorization") ?? "");
    const matches = (want: Buffer | undefined) => want && got.length === want.length && timingSafeEqual(got, want);
    let path: string;
    try {
      path = decodeURI(c.req.path);
    } catch {
      return c.json({ error: "invalid path" }, 400);
    }
    const git = path === "/internal/git-token/revoke" || /^\/internal\/projects\/[^/]+\/(?:git-token|bundle)$/.test(path);
    if (matches(git ? checkout : control) && scoped) {
      // Hono keeps the body it read here for the route's own `c.req.json()`.
      const body = bodyHash(new Uint8Array(await c.req.arrayBuffer()));
      const assignment = workerAssignment(c.req.header("x-gespann-assignment"), config.sessionSecret, git ? scoped.checkout : scoped.control, c.req.method, path, body);
      if (!assignedRoute(db, assignment, path)) return c.json({ error: "worker assignment expired or does not cover this request" }, 403);
    } else if (!(config.sessionSecret && (!scoped || scoped.allowLegacy) && matches(legacy))) {
      return c.json({ error: "unauthorized" }, 401);
    }
    return next();
  });

  const notFound = (c: Context, what: string) => c.json({ error: `${what} not found` }, 404);
  const runOf = (c: Context): { run: Run; p: Project } | null => {
    const run = db.run_(Number(c.req.param("id")));
    const p = run ? db.project(run.project_id) : undefined;
    return run && p ? { run, p } : null;
  };
  const jobOf = (c: Context) => {
    const job = db.job(Number(c.req.param("id")));
    const p = job ? db.project(job.project_id) : undefined;
    return job && p ? { job, p } : null;
  };
  /** GitHub did not answer: the orchestrator decides what that means for the job. */
  const upstream = (c: Context, err: unknown) => c.json({ error: err instanceof Error ? err.message : String(err) }, 502);

  app.post("/internal/jobs/:id/admit", async (c) => {
    const found = jobOf(c);
    if (!found) return notFound(c, "job");
    try {
      // The owner's priority before the module decides goes with a wait: one set before a rise (a plan bought
      // meanwhile, also while the module answered) ends at the next publish.
      const owner = { id: found.p.owner_id, login: db.user(found.p.owner_id)?.login ?? "" };
      const priority = priorityFor(d.module, owner);
      const answer = await refusal(d, found.job, found.p);
      if (!isWait(answer)) return c.json({ refused: answer });
      // The orchestrator puts the job back into the queue itself, with its lease and journal, in one transaction.
      return c.json({ refused: null, later: { ...answer, priority } });
    } catch (err) {
      return c.json({ refused: (err as Error).message });
    }
  });

  app.post("/internal/jobs/:id/sandbox-ready", async (c) => {
    const jobId = Number(c.req.param("id"));
    const row = db.sql.prepare("select ready_ms from sandbox_intervals where job_id = ? order by id limit 1").get(jobId);
    if (row) await d.module?.sandboxReady?.(jobId, Number(row.ready_ms));
    return c.json({});
  });

  app.post("/internal/jobs/:id/ended", async (c) => {
    const found = jobOf(c);
    if (!found) return notFound(c, "job");
    try {
      if (found.job.finished && found.job.run_id !== null) removeTrackerInputs(config.dataDir, found.job.run_id);
      await ended(d, found.job, found.p);
    } catch (err) {
      // Not taken: the orchestrator keeps the end in its outbox and sends it again.
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 503);
    }
    return c.json({});
  });

  app.get("/internal/runs/:id/pull", async (c) => {
    const found = runOf(c);
    if (!found) return notFound(c, "run");
    const { p, run } = found;
    if (withoutPullRequest(p, run)) return c.json({ pull: null });
    const pr = await d.github().pull(p.installation_id, p.repo, run.pr).catch(() => null);
    return c.json({ pull: pr ? { state: pr.state, merged: !!pr.merged, head: pr.head.sha } : null });
  });

  app.post("/internal/runs/:id/skip-closed", async (c) => {
    const found = runOf(c);
    if (!found) return notFound(c, "run");
    const { p, run } = found;
    if (withoutPullRequest(p, run)) return c.json({ skipped: false });
    return withPrLock(p, run.pr, () => retryRunSnapshot(async () => {
      const result = await readPrState(d, p, run.pr, run.id).catch((err: unknown) => {
        if (err instanceof StaleRunSnapshot) throw err;
        return null;
      });
      return c.json({ skipped: !!result?.skipped.length });
    }));
  });

  const ci = (route: "legacy" | "decision") => async (c: Context<Env>) => {
    const found = runOf(c);
    if (!found) return notFound(c, "run");
    const { p, run } = found;
    const { jobId, protocol } = await c.req.json<{ jobId?: number; protocol?: number }>();
    const job = db.job(Number(jobId));
    if (!job || job.run_id !== run.id || job.project_id !== p.id) return notFound(c, "job for this run");
    // A worker that does not announce protocol 2 saves every CI skip as a plain SKIP. It gets the legacy
    // handler: the server applies the wait or the skip (BLOCKED, failed checks) under the worker's claim.
    const legacy = route === "legacy" || protocol !== CI_DECISION_PROTOCOL;
    if (withoutPullRequest(p, run)) return c.json(legacy ? { step: "go" } : { kind: "go" });
    if (legacy && run.status === "done" && (run.outcome === "SKIP" || run.outcome === "BLOCKED")) return c.json({ step: "skipped" });
    const log = (s: string) => db.appendLog(job.id, s);
    const result = await ciDecision(d, job, p, run);
    const { decision } = result;
    const owns = () => db.ownsCiJob(job);
    if (!owns()) return c.json(legacy ? { step: "go" } : { kind: "go" });
    if (legacy) {
      const step = await awaitChecks(d, job, p, run, log, result);
      if (step !== "go") return c.json({ step });
    } else {
      waitPhase(db, run.id, "Upstream CI");
      if (decision.kind !== "go") {
        if (decision.kind === "wait") await publishCiWait(d, job, p, run, decision, result.rateLimited);
        return c.json(decision);
      }
      waitPhase(db, run.id, "Queue wait");
    }
    const go = () => c.json(legacy ? { step: "go" } : decision);
    const reason = "the pull request changed or is outside automatic testing";
    const skip = () => c.json(legacy ? { step: "skipped" } : { kind: "skip", reason });
    // Revalidate the PR before allowing the worker to request a sandbox.
    return withPrLock(p, run.pr, () => retryRunSnapshot(async () => {
      if (!owns()) return go();
      const result = await readPrState(d, p, run.pr, run.id, owns).catch((err: unknown) => {
        if (err instanceof StaleRunSnapshot) throw err;
        return null;
      });
      if (!owns()) return go();
      const current = db.run_(run.id);
      if (!current || current.status === "cancelled") return skip();
      if (!result) return go();
      const { pr } = result;
      const obsolete = db.write(() => {
        if (!owns()) return null;
        checkRunSnapshot(db, p.id, pr);
        const project = db.project(p.id) ?? p;
        const latest = db.run_(run.id);
        if (latest?.status === "cancelled") return [];
        if (latest && pr.state === "open" && sameRepository(project, pr) && matchesPull(latest, pr) && (!latest.automatic || automaticTestAllowed(db, project, pr))) return null;
        return db.cancelQueuedRuns(p.id, run.pr, reason, run.id);
      });
      if (!obsolete) return go();
      for (const old of obsolete) {
        await neutralizeObsoleteCheck(d, p, old, reason).catch((err: Error) => log(`could not complete the GitHub check: ${err.message}`));
      }
      return skip();
    }));
  };

  app.post("/internal/runs/:id/ci-decision", ci("decision"));
  app.post("/internal/runs/:id/await-checks", ci("legacy"));

  app.post("/internal/runs/:id/check", async (c) => {
    const found = runOf(c);
    if (!found) return notFound(c, "run");
    const { p, run } = found;
    if (withoutPullRequest(p, run)) return c.json({});
    const { title, summary } = await c.req.json<{ title?: string; summary?: string }>();
    // Progress only: the run goes on when GitHub does not take it. A head a person approved keeps its neutral check.
    await pendingCheck(d, p, run, { status: "in_progress", title: String(title ?? ""), summary: String(summary ?? "") });
    return c.json({});
  });

  app.post("/internal/projects/:id/git-token", async (c) => {
    const p = db.project(Number(c.req.param("id")));
    if (!p) return notFound(c, "project");
    if (p.source) return c.json({ error: `project ${p.id} is a local repository: fetch its bundle instead` }, 409);
    try {
      const token = await d.github().checkoutToken(p.installation_id, p.repo_id);
      // Older workers request a token by project. Protect evidence for concurrent runs on that project.
      if (db.sql.prepare("select 1 from sqlite_master where name='job_steps' and type='table'").get()) {
        const forms = [token, Buffer.from(`x-access-token:${token}`).toString("base64")];
        const key = "output.checkout." + createHash("sha256").update(token).digest("hex");
        db.sql.prepare("insert or ignore into job_steps(job_id,key,result) select id,?,? from jobs where project_id=? and run_id is not null and status='running'").run(key, seal(config.sessionSecret, JSON.stringify(forms)), p.id);
      }
      return c.json({ token }, 200, { "Cache-Control": "no-store" });
    } catch (err) {
      // JSON parser errors can quote the response body, which may contain a credential.
      const message = err instanceof SyntaxError ? "GitHub returned invalid JSON"
        : err instanceof Error ? err.message : String(err);
      const run = db.sql.prepare("select run_id from jobs where project_id=? and status='running' and run_id is not null limit 1").get(p.id);
      const safe = run ? db.evidence(Number(run.run_id))(message) : outputFilter()(message);
      console.error(JSON.stringify({ level: "error", at: "checkout token", project: p.id, message: safe }));
      if (err instanceof GithubError) {
        if (err.status >= 500 || err.status === 408 || isRateLimit(err)) {
          return c.json({ error: "GitHub is temporarily unable to issue a checkout token." }, 502);
        }
        const action = err.status === 401
          ? "Ask an administrator to check the GitHub App ID, private key and server clock."
          : "Check that the GitHub App is installed for this repository and has Contents read access.";
        return c.json({ error: `GitHub ${err.status} refused the checkout token. ${action}` }, 409);
      }
      if (err instanceof TypeError || err instanceof SyntaxError
        || (err instanceof DOMException && ["AbortError", "TimeoutError"].includes(err.name))) {
        return c.json({ error: "GitHub is temporarily unable to issue a checkout token." }, 502);
      }
      return c.json({ error: "Could not get a repository-scoped checkout token. Ask an administrator to check the GitHub App configuration and server logs." }, 409);
    }
  });

  app.post("/internal/git-token/revoke", async (c) => {
    const { token } = await c.req.json<{ token?: unknown }>();
    if (typeof token !== "string" || !token) return c.json({ error: "Missing checkout token" }, 400);
    try {
      await d.github().revokeCheckoutToken(token);
      return c.body(null, 204);
    } catch {
      return c.json({ error: "GitHub did not revoke the checkout token" }, 502);
    }
  });

  app.get("/internal/runs/:id/access-policy", async (c) => {
    const found = runOf(c);
    if (!found) return notFound(c, "run");
    try {
      return c.json(await policyOf(found, AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10_000)])));
    } catch (err) {
      if (err instanceof PolicyUnavailable) return c.json({ error: err.message }, err.status);
      throw err;
    }
  });

  app.get("/internal/runs/:id/context", async (c) => {
    const found = runOf(c);
    if (!found) return notFound(c, "run");
    // A worker from before the approved key policy sends no ACCESS_FORMAT: its run goes on exactly as
    // before, and the run, the Setup page and the server log say that the policy is not in force.
    noteWorker(db, c.req.header(ACCESS_FORMAT_HEADER), found.run.id);
    // `accessFormat` tells a current worker that this server serves the approved key policy.
    // The calling agent's summary stands in for the PR text; the Jira issues the branch or summary names set the goal.
    if (found.p.source) return c.json({ ...(await liteIssues(d, found.p, found.run)), prText: liteContext(found.run), accessFormat: ACCESS_FORMAT });
    // A quick check has no pull request to read: the calling agent's summary is all the tester gets.
    if (isBranchCheck(found.p, found.run)) return c.json({ prText: liteContext(found.run), issues: [], issuesMd: "", references: [], unread: null, accessFormat: ACCESS_FORMAT });
    try {
      const linear = found.run.fork === 1 ? null : linearKeyOf(d, found.p);
      const jira = found.run.fork === 1 ? null : jiraOf(d, found.p);
      const ctx = await prContext(d.github(), found.p, found.run.pr, { linear, jira }, jiraNet(d), found.run);
      db.updateRun(found.run.id, {
        tracker_notice: ctx.trackerNotice,
        ...(ctx.trackerIssues.length ? { tracker_context: JSON.stringify(ctx.trackerIssues) } : {}),
      });
      const { prText, issues } = ctx;
      // Saved next to the run's screenshots; the orchestrator hands them to the tester.
      const saved = await saveImages(join(config.dataDir, "runs", String(found.run.id)), ctx.images, imageNet(d, linear, jira), (u) => isOwnProof(config.baseUrl, u), !found.p.private);
      const unread = [ctx.unread, ...saved.failed.map((f) => `could not read ${f}`)].filter(Boolean).join("; ") || null;
      return c.json({ prText: withGoal(prText, found.run.goal), issues, issuesMd: issuesText(issues), references: saved.images, unread, accessFormat: ACCESS_FORMAT });
    } catch (err) {
      return upstream(c, err);
    }
  });

  app.post("/internal/runs/:id/report", async (c) => {
    const found = runOf(c);
    if (!found) return notFound(c, "run");
    // No check, no comment, no gate: the calling agent reads the result over MCP.
    if (withoutPullRequest(found.p, found.run)) return c.json({});
    const body = await c.req.json<{ jobId?: number }>();
    const job = body.jobId === undefined ? undefined : db.job(Number(body.jobId));
    if (body.jobId !== undefined && (!job || job.run_id !== found.run.id || job.project_id !== found.p.id)) {
      return notFound(c, "job for this run");
    }
    const log = (s: string) => { if (job) db.appendLog(job.id, s); };
    await publishRun(d, found.run.id, false, log);
    return c.json({});
  });

  // Lite: the repository's local branches as a git bundle the orchestrator fetches into the sandbox.
  app.post("/internal/projects/:id/bundle", async (c) => {
    const p = db.project(Number(c.req.param("id")));
    if (!p) return notFound(c, "project");
    if (!p.source) return c.json({ error: `project ${p.id} is a GitHub repository: ask for a git token instead` }, 409);
    try {
      return c.json({ file: await writeBundle(config.dataDir, config.liteRoot, p) });
    } catch (err) {
      return upstream(c, err);
    }
  });
}
