import { checkRunSnapshot, retryRunSnapshot, StaleRunSnapshot } from "./observations.ts";
import { readPrState } from "./pulls.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type { Context, Hono } from "hono";
import type { Judged } from "../verify/verdict.ts";
import type { AppDeps, Env } from "./app.ts";
import { isLoopbackHostname } from "./config.ts";
import type { Db, Project, Run } from "./db.ts";
import { automaticTestAllowed, matchesPull, neutralizeObsoleteCheck, withPrLock } from "./gate.ts";
import { sameRepository } from "./fork.ts";
import { GithubError } from "./github.ts";
import { isWait, priorityFor } from "./extension.ts";
import { awaitChecks, ended, issuesText, pendingCheck, prContext, refusal, report } from "./jobs.ts";
import { type JiraAccess, jiraAuth, type JiraNet, onJira } from "./jira.ts";
import { type ImageNet, saveImages } from "./references.ts";
import { open } from "./openrouter.ts";
import { liteContext, writeBundle } from "./local.ts";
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
 * When the orchestrator's heartbeat changed, by this server's own monotonic clock: the worker's `beat`
 * timestamp never counts, so a worker clock ahead cannot lengthen a promise and one behind cannot cut it
 * short. A heartbeat this server sees for the first time was written after the look before, which still
 * saw the previous one; the first look after this server started cannot tell when its heartbeat was
 * written, so nothing rests on it until the next one arrives.
 */
export class BeatWatch {
  private raw: string | null | undefined = undefined;
  private lastLook: number | undefined = undefined;
  private since: number | undefined = undefined;

  /** Looks at the stored heartbeat `raw` at `now` (this server's `performance.now()`). */
  look(raw: string | null, now: number): void {
    if (raw !== this.raw) {
      this.since = this.raw === undefined ? undefined : this.lastLook;
      this.raw = raw;
    }
    this.lastLook = now;
  }

  /** The heartbeat `raw` was written no earlier than this; undefined: this server cannot tell. */
  writtenSince(raw: string | null): number | undefined {
    return raw === this.raw ? this.since : undefined;
  }
}

/** This server process's view of the heartbeat. */
export const beats = new BeatWatch();
/** How often the server looks at the heartbeat; a look is also taken with every Settings answer. */
export const BEAT_LOOK_MS = 2_000;

/** Looks at the heartbeat now and every `BEAT_LOOK_MS`, so a new one is dated within that. */
export function watchBeats(db: Db): void {
  const look = () => beats.look(db.setting("orchestrator") ?? null, performance.now());
  look();
  setInterval(look, BEAT_LOOK_MS).unref();
}

/**
 * What this installation is configured to do with one tester account in this user's project sandboxes:
 * `account` "key" is an API key the model relay can carry, "other" a credential it cannot (a sign-in, a
 * Copilot or Claude subscription token), "endpoint" the instance's own Codex endpoint, which may have no
 * key. Every answer that rests on the orchestrator (out, in for a key, no key at all) needs a heartbeat
 * written less than `PRESENT_MS` ago by this server's clock (`written`, from `BeatWatch`; `now` on the same
 * clock), from an orchestrator that says it never falls back (`relayVersion` 1); otherwise unknown.
 * `expiresIn` says how long that stays so: the promise ends at most `PRESENT_MS` after the heartbeat was
 * written, whatever the worker's clock says.
 */
export function sandboxPlacement(s: OrchestratorState | null, login: string, account: "key" | "other" | "endpoint", written: number | undefined, now: number): SandboxPlacement {
  const current = !!s && written !== undefined && now - written < PRESENT_MS;
  const expiresIn = current ? written + PRESENT_MS - now : undefined;
  if (account === "endpoint") {
    if (current && s?.relayVersion === 1 && s.endpointKey === false) return { place: "keyless", platforms: [], expiresIn };
    account = "key";
  }
  const platforms = (["linux", "macos"] as const).flatMap((platform) => {
    const p = current ? providerFor(s, login, platform) : null;
    if (!p) return [];
    const place: SandboxPlace = account === "other" ? "in" : s?.relayVersion !== 1 || typeof p.relay !== "boolean" ? "unknown" : p.relay ? "out" : "in";
    return [{ platform, place }];
  });
  const places = new Set(platforms.map((p) => p.place));
  const only = places.size === 1 ? [...places][0] : undefined;
  const place = places.size === 0 || places.has("unknown") ? (account === "other" ? "in" : "unknown") : (only ?? "mixed");
  // A sign-in goes in whatever the orchestrator says; everything else lasts as long as its heartbeat.
  return account === "other" || place === "unknown" || expiresIn === undefined ? { place, platforms } : { place, platforms, expiresIn };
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

/** The project owner's Linear key, null without one, or an Error when the stored key no longer opens. */
function linearKeyOf(d: AppDeps, p: Project): string | Error | null {
  const sealed = d.db.linear(p.owner_id)?.linear_key;
  if (!sealed) return null;
  try {
    return open(d.config.sessionSecret, sealed);
  } catch {
    return new Error("the Linear key cannot be opened with this SESSION_SECRET; connect Linear again in Settings");
  }
}

/** The project owner's Jira, null without one, or an Error when the stored token no longer opens. */
function jiraOf(d: AppDeps, p: Project): JiraAccess | Error | null {
  const j = d.db.jira(p.owner_id);
  if (!j?.jira_token || !j.jira_url) return null;
  try {
    return { url: j.jira_url, user: j.jira_user ?? "", token: open(d.config.sessionSecret, j.jira_token) };
  } catch {
    return new Error("the Jira token cannot be opened with this SESSION_SECRET; connect Jira again in Settings");
  }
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
  try {
    return u.origin === new URL(baseUrl).origin && u.pathname.startsWith("/proof/");
  } catch {
    return false;
  }
}

export function mountInternal(app: Hono<Env>, d: AppDeps): void {
  const { db, config } = d;
  if (config.usesGeneratedSessionSecret) {
    app.use("/internal/*", async (c, next) => {
      // Check Host itself: the request URL and forwarded headers can come from a proxy.
      const host = c.req.header("host")?.toLowerCase().match(/^(\[[a-f0-9:.]+\]|[a-z0-9._-]+)(?::\d{1,5})?$/)?.[1];
      if (!host || !isLoopbackHostname(host)) return c.json({ error: "internal API host not allowed" }, 403);
      return next();
    });
  }
  const want = Buffer.from(`Bearer ${internalToken(config.sessionSecret)}`);
  app.use("/internal/*", async (c, next) => {
    const got = Buffer.from(c.req.header("authorization") ?? "");
    if (!config.sessionSecret || got.length !== want.length || !timingSafeEqual(got, want)) return c.json({ error: "unauthorized" }, 401);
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
    if (p.source) return c.json({ pull: null });
    const pr = await d.github().pull(p.installation_id, p.repo, run.pr).catch(() => null);
    return c.json({ pull: pr ? { state: pr.state, merged: !!pr.merged, head: pr.head.sha } : null });
  });

  app.post("/internal/runs/:id/skip-closed", async (c) => {
    const found = runOf(c);
    if (!found) return notFound(c, "run");
    const { p, run } = found;
    if (p.source) return c.json({ skipped: false });
    return withPrLock(p, run.pr, () => retryRunSnapshot(async () => {
      const result = await readPrState(d, p, run.pr, run.id).catch((err: unknown) => {
        if (err instanceof StaleRunSnapshot) throw err;
        return null;
      });
      return c.json({ skipped: !!result?.skipped.length });
    }));
  });

  // The PR's other checks come first: "later" put the job back into the queue (not_before), "skipped" ended the run as SKIP.
  app.post("/internal/runs/:id/await-checks", async (c) => {
    const found = runOf(c);
    const { jobId } = await c.req.json<{ jobId?: number }>();
    const job = db.job(Number(jobId));
    if (!found || !job) return notFound(c, found ? "job" : "run");
    // A local branch has no CI that gespann could wait for.
    if (found.p.source) return c.json({ step: "go" });
    const log = (s: string) => db.appendLog(job.id, s);
    const step = await awaitChecks(d, job, found.p, found.run, log);
    if (step !== "go") return c.json({ step });
    const { p, run } = found;
    // Check again after CI, immediately before the orchestrator can request a sandbox.
    return withPrLock(p, run.pr, () => retryRunSnapshot(async () => {
      const result = await readPrState(d, p, run.pr, run.id).catch((err: unknown) => {
        if (err instanceof StaleRunSnapshot) throw err;
        return null;
      });
      const current = db.run_(run.id);
      if (!current || current.status === "cancelled") return c.json({ step: "skipped" });
      if (!result) return c.json({ step: "go" });
      const { pr } = result;
      const reason = "the pull request changed or is outside automatic testing";
      const obsolete = db.writeRunChange(() => {
        checkRunSnapshot(db, p.id, pr);
        const project = db.project(p.id) ?? p;
        const latest = db.run_(run.id);
        if (latest?.status === "cancelled") return [];
        if (latest && pr.state === "open" && sameRepository(project, pr) && matchesPull(latest, pr) && (!latest.automatic || automaticTestAllowed(db, project, pr))) return null;
        return db.cancelQueuedRuns(p.id, run.pr, reason, run.id);
      });
      if (!obsolete) return c.json({ step: "go" });
      for (const old of obsolete) {
        await neutralizeObsoleteCheck(d, p, old, reason).catch((err: Error) => log(`could not complete the GitHub check: ${err.message}`));
      }
      return c.json({ step: "skipped" });
    }));
  });

  app.post("/internal/runs/:id/check", async (c) => {
    const found = runOf(c);
    if (!found) return notFound(c, "run");
    const { p, run } = found;
    if (p.source) return c.json({});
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
      return c.json({ token: await d.github().checkoutToken(p.installation_id, p.repo_id) }, 200, { "Cache-Control": "no-store" });
    } catch (err) {
      // JSON parser errors can quote the response body, which may contain a credential.
      const message = err instanceof SyntaxError ? "GitHub returned invalid JSON"
        : err instanceof Error ? err.message : String(err);
      console.error(JSON.stringify({ level: "error", at: "checkout token", project: p.id, message }));
      if (err instanceof GithubError) {
        if (err.status >= 500 || [408, 429].includes(err.status) || err.rateLimited) {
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

  app.get("/internal/runs/:id/context", async (c) => {
    const found = runOf(c);
    if (!found) return notFound(c, "run");
    // The calling agent's summary stands in for the PR text; a local branch links no issues.
    if (found.p.source) return c.json({ prText: liteContext(found.run), issues: [], issuesMd: "", references: [], unread: null });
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
      return c.json({ prText, issues, issuesMd: issuesText(issues), references: saved.images, unread });
    } catch (err) {
      return upstream(c, err);
    }
  });

  app.post("/internal/runs/:id/report", async (c) => {
    const found = runOf(c);
    if (!found) return notFound(c, "run");
    // No check, no comment, no gate: the calling agent reads the result over MCP.
    if (found.p.source) return c.json({});
    const body = await c.req.json<{ jobId?: number; judged?: Judged | null; files?: string[] }>();
    const jobId = Number(body.jobId);
    const log = (s: string) => (Number.isInteger(jobId) && jobId > 0 ? db.appendLog(jobId, s) : undefined);
    await report(d, found.p, found.run, body.judged ?? null, Array.isArray(body.files) ? body.files : [], log);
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
