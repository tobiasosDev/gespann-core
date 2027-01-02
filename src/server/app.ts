import { filterArtifact, filterEvidence } from "../verify/output.ts";
import { previousMediaName } from "./evidence.ts";
import { APP_SECRETS, openStoredSecret } from "./rotate-secrets.ts";
import { readRunSnapshot, checkRunSnapshot, retryRunSnapshot, StaleRunSnapshot, type RunSnapshot } from "./observations.ts";
import { logTimings, publishPhase, recordPush, runSpans } from "./timings.ts";
import { sizeVideoNotices } from "./size-video-notices.ts";
import { installationEvent } from "./installations.ts";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { GRANT_CHECK_MESSAGE, GrantCheckError, grantResolver, permits, roleNeeded, type ProjectRole } from "./roles.ts";
import { createReadStream, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { html, raw } from "hono/html";
import { routePath } from "hono/route";
import { matchesTriggerPath, triggerByMetadata } from "../verify/plan.ts";
import type { Judged } from "../verify/verdict.ts";
import { parseProgress } from "../verify/progress.ts";
import { DEFAULT_CHECKS } from "../verify/prompt.ts";
import { catalog, isKit, kitNames } from "../verify/kits.ts";
import { ACCESS_NAME_RE, isValidPddCheckApp, isValidPddCheckName, parseRecipe, type Access, type Trigger } from "../verify/recipe.ts";
import { isProofStopWhy, proofStop } from "../verify/pdd.ts";
import { accessPending, approvedSaved, managesAccess, savedAccess } from "./access-policy.ts";
import { legacyWorker, LEGACY_WORKER } from "./worker-protocol.ts";
import { viewportsOf, VIEWPORTS } from "../verify/viewports.ts";
import { BRANCH_RE, MAX_BRANCHES, projectBranches, recipeTrigger, storeBranches, targetBranches, targetsBase } from "./branches.ts";
import { type Config, type GithubApp } from "./config.ts";
import { ALERT_KINDS, ALERT_MAX_AFTER, alertRules, confirmMail, readConfirmToken } from "./alerts.ts";
import { AGENT_PROVIDERS, type Db, testerList, type Project, type Release, REPO_MAX_AGE, REPO_READ_GRACE, type Run, SIGN_IN_AGENTS, type User, WEBHOOK_KEEP_DAYS } from "./db.ts";
import { attention } from "./attention.ts";
import { overview, overviewWeeks } from "./overview.ts";
import { RECORDED } from "./comment.ts";
import { sizeOfFile } from "../verify/sizes.ts";
import { approvedToTest, type ForkGate, forkGate, hostRefusal, isFork, maintainerNeeded, sameRepository, TEST, testCommand, type ScanNote, waitingCheck } from "./fork.ts";
import { renderScan, type Scan, scanDiff } from "./scan.ts";
import { APPROVE, applyGate, approve, GATE_LABEL, gated, matchesPull, neutralizeObsoleteCheck, offTarget, reconcileGateReleases, refreshComment, releaseAll, trackerTitles, withPrLock } from "./gate.ts";
import { legacyJiraProjects, parseTrackerPolicy, readTrackerPolicy } from "./tracker-policy.ts";
import { appManifest, CHECK_NAME, convertManifest, Github, githubUnavailable, type CheckIdentity, type OtherChecks, type PullRequest, verifySignature } from "./github.ts";
import { capFor, firstRunFor, type ServerModule, supportEmail } from "./extension.ts";
import { jiraBaseUrl, type JiraSite, jiraSite, type Lookup } from "./jira.ts";
import { hostSizeFor, jiraNet, mountInternal, NO_MACOS, orchestratorPresent, orchestratorState, readBeats, sandboxPlacement, serverReadiness, servesMacos, unservedBy } from "./internal.ts";
import { isBranchCheck, readBranchTarget } from "./branch-check.ts";
import { completeRead, proofWaitOf, publishRun, unreadCiSkip } from "./jobs.ts";
import { linearWorkspace } from "./linear.ts";
import { LiteError, queueLite, rereadTarget } from "./local.ts";
import { MAX_RUNS_PER_HEAD, mcpRespond, type McpDeps, type Viewer } from "./mcp.ts";
import { mountOAuth } from "./oauth.ts";
import { AGENT_MODEL_RE, AgentKeyError, checkAgentKey, isKeyAgent, KEY_AGENT_INFO, KEY_AGENTS } from "./agentkeys.ts";
import { DEFAULT_OUTCOMES, reachable, saveWebhook, testWebhook, WebhookBusy, WebhookError, webhookOutcomes, webhookUrl, webhookView } from "./webhooks.ts";
import { checkKey, type Fetch, listModels, OPENROUTER_MODEL_RE, OpenRouterError, type OpenRouterModel, seal, suggestModels } from "./openrouter.ts";
import { type Mailer, validEmail } from "./mail.ts";
import { readPrState } from "./pulls.ts";
import { bodyTooLarge, boundedBody, readBoundedBody } from "./request-body.ts";
import { type Outcome, weekOf, weeklyReport } from "./report.ts";
import { pageCss, pageFonts } from "./page-style.ts";
import { applyEdit, copyMedia, LIMITS, mediaOf, periodOf, planRelease, releaseDir, releaseMarkdown, releasePage, removeMedia, type ReleaseContent, validDate } from "./releases.ts";
import { afterGithub, landingAfterSignIn, linkTag, mountSignIn, signInMethods, syncRepos } from "./signin.ts";

/**
 * Codex models offered in Settings; users may also keep Codex's default or enter a custom model slug.
 * `rates`: OpenAI's Codex credits per 1M tokens (input / cached input / output). `bench`, `recommended`
 * and `note` come from the tester benchmark in docs/models.md: right verdicts of `of`, and the mean
 * credits one test PR used.
 */
const CODEX_MODELS: {
  id: string;
  name: string;
  rates: { input: number; cached: number; output: number };
  bench?: { right: number; of: number; credits: number };
  recommended?: true;
  note?: string;
}[] = [
  { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", rates: { input: 25, cached: 1.25, output: 125 }, bench: { right: 14, of: 14, credits: 1.5 }, recommended: true },
  { id: "gpt-6.2-sol", name: "GPT-6.2-Sol", rates: { input: 50, cached: 2.5, output: 250 }, bench: { right: 14, of: 14, credits: 3.6 } },
  { id: "gpt-6.1-sol", name: "GPT-6.1-Sol", rates: { input: 50, cached: 2.5, output: 250 }, bench: { right: 14, of: 14, credits: 3.4 } },
  { id: "gpt-6-luna", name: "GPT-6-Luna", rates: { input: 2.5, cached: 0.25, output: 12.5 }, bench: { right: 13, of: 14, credits: 0.25 }, note: "The cheapest, but in our benchmark it passed a PR that broke a total. Not recommended for testing." },
  { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", rates: { input: 200, cached: 10, output: 1000 } },
  { id: "gpt-6.2-astra", name: "GPT-6.2-Astra", rates: { input: 200, cached: 10, output: 1000 } },
  { id: "gpt-6-astra", name: "GPT-6-Astra", rates: { input: 250, cached: 25, output: 1250 } },
];

/** A model slug: Codex's own (`gpt-6.2-sol`) or OpenRouter's (`anthropic/claude-x`). */
/** Why a job that needs the tester cannot start yet, naming every tester there is. */
const CONNECT_TESTER = `connect a tester in Settings first: ${testerList()}`;
const MODEL_RE = /^[A-Za-z0-9._:/-]{1,160}$/;
const MODEL_HINT = "model: letters, digits, . _ : / - only";

/** The built React app: dist/web, next to dist/server when built, or ../../dist/web from src. */
const WEB = [new URL("../web/", import.meta.url), new URL("../../dist/web/", import.meta.url)].map((u) => fileURLToPath(u)).find((p) => existsSync(join(p, "index.html")));
/** The app's fonts for the pages the server renders itself (release notes, setup, agent sign-in). */
const PAGE_FONTS = pageFonts(WEB);
/** Instance setup: one narrow column on the app's paper or night. */
const SETUP_CSS = `${pageCss(PAGE_FONTS)}
main{max-width:28rem;margin:3rem auto;padding:0 1rem}
h1{font-size:2rem;line-height:1.15;margin:0 0 1rem}
p{color:var(--muted-foreground)}
input{box-sizing:border-box;width:100%;margin:.4rem 0 1rem;border:1px solid var(--input);border-radius:6px;background:var(--card);color:var(--foreground)}
input,button{font:inherit;padding:.6rem .75rem}
button{border:0;border-radius:6px;background:var(--primary);color:var(--primary-foreground);font-weight:600;cursor:pointer}
p.error{display:flex;gap:.5rem;align-items:flex-start;color:var(--bad)}
p.error svg{flex:none;margin-top:.25rem}`;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};
const CSP =
  "default-src 'self'; img-src 'self' data: https://avatars.githubusercontent.com; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; form-action 'self' https://github.com; base-uri 'none'";

export type Env = { Variables: { user: User | null; session: string | null } };

export interface AppDeps {
  config: Config;
  db: Db;
  /** Throws when the instance has no GitHub App yet. */
  github: () => Github;
  githubReady: () => boolean;
  /** Optional observer of accepted background webhook work. */
  webhookTask?: (task: Promise<void>) => void;
  /** `SERVER_MODULE`: its routes, sidebar links and Settings cards. */
  module?: ServerModule | null;
  /** For calls to OpenRouter (tests pass a fake); default the global fetch. */
  fetch?: Fetch;
  /** Resolves Jira host names before a call (tests pass a fake); default the system resolver. */
  lookup?: Lookup;
  /** gespann's mail (mail.ts); without one, nobody is asked for an address and nothing is mailed. */
  mailer?: Mailer | null;
}

/** The GitHub App's secrets: in the settings table they are sealed with SESSION_SECRET, like every other secret. */
type StoredApp = Partial<GithubApp> & { sealed?: boolean };

export function saveGithubApp(config: Config, db: Db, app: Partial<GithubApp>): void {
  const row: StoredApp = { ...app, sealed: true };
  for (const k of APP_SECRETS) if (app[k]) row[k] = seal(config.sessionSecret, app[k]);
  db.setSetting("github_app", JSON.stringify(row));
}

/** Rows from before sealing hold the private key in plain text: seal them once at startup. True when it did. */
export function sealStoredGithubApp(config: Config, db: Db): boolean {
  const stored = db.setting("github_app");
  const row = stored ? (JSON.parse(stored) as StoredApp) : null;
  if (!row || row.sealed || !APP_SECRETS.some((k) => row[k])) return false;
  saveGithubApp(config, db, row);
  return true;
}

export function githubApp(config: Config, db: Db): GithubApp | null {
  const stored = db.setting("github_app");
  const { sealed, ...row } = stored ? (JSON.parse(stored) as StoredApp) : {};
  // A secret the environment sets is never opened, so it still works when SESSION_SECRET changed.
  if (sealed) for (const k of APP_SECRETS) if (row[k] && !config.github[k]) row[k] = openStoredSecret(config, row[k]);
  const merged = { ...row, ...config.github };
  return merged.appId && merged.privateKey && merged.webhookSecret && merged.clientId && merged.clientSecret && merged.slug ? (merged as GithubApp) : null;
}

/**
 * Serves a file from disk, streamed. Answers byte ranges (206) with ETag and Last-Modified
 * validators, which Safari on iOS (AVFoundation) needs to stitch partial ranges reliably.
 * Videos name an encoding so that a reverse proxy does not gzip them (Traefik ignores `no-transform`): that drops
 * their length, a CDN then answers its first range request with 200, and the browser jumps to the start on every seek.
 */
export function sendFile(c: Context, path: string, cache: string): Response {
  if (!existsSync(path)) return c.text("Not found", 404);
  const stat = statSync(path);
  const size = stat.size;
  const type = TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
  const etag = `"${size}-${Math.trunc(stat.mtimeMs)}"`;
  const lastModified = stat.mtime.toUTCString();
  const headers: Record<string, string> = {
    "Content-Type": type,
    ...(type.startsWith("video/") ? { "Content-Encoding": "identity" } : {}),
    "Cache-Control": cache,
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
    ETag: etag,
    "Last-Modified": lastModified,
  };
  const ifNoneMatch = c.req.header("if-none-match");
  if (ifNoneMatch && ifNoneMatch.split(",").some((t) => { const v = t.trim(); return v === "*" || v.replace(/^W\//, "") === etag; })) {
    return new Response(null, { status: 304, headers });
  }
  const rawRange = c.req.header("range")?.trim() ?? "";
  const ifRange = c.req.header("if-range")?.trim();
  const rangeAllowed = !ifRange || ifRange === etag || ifRange === lastModified;
  const range = rangeAllowed ? /^bytes=(\d*)-(\d*)$/.exec(rawRange) : null;
  if (range && (range[1] || range[2])) {
    // "bytes=a-b", "bytes=a-" or the last n bytes "bytes=-n".
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
    const body = c.req.method === "HEAD" ? null : (Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream);
    return new Response(body, { status: 206, headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) } });
  }
  const body = c.req.method === "HEAD" ? null : (Readable.toWeb(createReadStream(path)) as ReadableStream);
  return new Response(body, { headers: { ...headers, "Content-Length": String(size) } });
}

/** Host names a lite instance answers to: anything else is a web page that rebound its own name to 127.0.0.1. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Lifetime of the browser credential. Project grants have their own, shorter lifetime. */
const SESSION_DAYS = 7;

/** A 401 that points agents at the OAuth sign-in (MCP authorization, RFC 9728). */
function mcpDenied(c: Context, baseUrl: string, message: string, tokenSent: boolean): Response {
  c.header("WWW-Authenticate", `Bearer realm="gespann", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp"${tokenSent ? ', error="invalid_token"' : ""}`);
  return c.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }, 401);
}

class HttpError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 503;
  constructor(status: 400 | 401 | 403 | 404 | 409 | 503, message: string) {
    super(message);
    this.status = status;
  }
}

const apiBody = boundedBody(256 * 1024);
const MCP_BODY_BYTES = 256 * 1024;
const WEBHOOK_BODY_BYTES = 4 * 1024 * 1024;

export function createApp(d: AppDeps): Hono<Env> {
  const { config, db } = d;
  db.evidenceSeed = config.sessionSecret;
  db.openEvidenceSecret = (sealed) => openStoredSecret(config, sealed);
  const app = new Hono<Env>();
  const secure = config.baseUrl.startsWith("https://");
  // ALLOWED_USERS closes the instance to everyone else, including users who signed in before.
  const allowed = (login: string) => !config.allowedUsers.length || config.allowedUsers.includes(login.toLowerCase());
  // Read per request: the orchestrator publishes each sandbox provider's size while it runs; a user's
  // number is the one of the provider that serves them.
  const hostSize = (login: string): number | null => hostSizeFor(orchestratorState(db), login);
  const f = d.fetch ?? fetch;
  const methods = signInMethods(d.module?.signIn);
  // OpenRouter's model list changes rarely; asked at most once an hour. Losing it on a restart is harmless.
  let models: { at: number; list: OpenRouterModel[] } | null = null;
  const openRouterModels = async (): Promise<OpenRouterModel[]> => {
    if (!models || Date.now() - models.at > 3_600_000) models = { at: Date.now(), list: await listModels(f) };
    return models.list;
  };
  // Lite: one local user, no sign-in. Created here, at start, when missing.
  const liteUser = config.lite ? db.liteUser() : null;
  const liteHosts = new Set([...LOCAL_HOSTS, new URL(config.baseUrl).hostname]);
  // With CODEX_BASE_URL set, Codex runs against that endpoint and needs no ChatGPT sign-in; another
  // agent chosen in Settings still needs its own key.
  const agentReady = (userId: number) => (config.codexEndpoint && (db.agent(userId)?.agent ?? "codex") === "codex") || db.agentReady(userId);

  // The orchestrator's API comes first: it has its own token and needs no session.
  mountInternal(app, d);

  // Readiness for monitors and load balancers: database, orchestrator heartbeat, no dead job lease. Only
  // booleans, so it is safe to leave public. /healthz stays the liveness probe. Answered before the session
  // lookup, which reads the database: a failing database must still get the four booleans.
  if (!liteUser) {
    app.get("/readyz", (c) => {
      const r = serverReadiness(db);
      c.header("Cache-Control", "no-store");
      return c.json(r, r.ok ? 200 : 503);
    });
  }

  app.use("*", async (c, next) => {
    // Without sign-in, the Host header is what keeps other web pages out (DNS rebinding).
    if (liteUser && !liteHosts.has(new URL(c.req.url).hostname)) return c.text("gespann lite answers on localhost only", 403);
    const sid = liteUser ? null : (getCookie(c, "gs") ?? null);
    const found = sid ? db.sessionUser(sid) : undefined;
    const user = liteUser ?? (found && allowed(found.login) ? found : null);
    c.set("user", user);
    c.set("session", user && !liteUser ? sid : null);
    await next();
    // Pages that set their own policy (the OAuth consent page) keep it.
    if (!c.res.headers.has("Content-Security-Policy")) c.header("Content-Security-Policy", CSP);
    c.header("X-Content-Type-Options", "nosniff");
    if (!c.res.headers.has("Referrer-Policy")) c.header("Referrer-Policy", "same-origin");
  });

  // Only a failed read starts a retry. A removal changes repos_dirty and bypasses the backoff.
  const retries = new Map<number, ReturnType<typeof setTimeout>>();
  const access = async (user: User, write = false, allowGrace = true): Promise<"ok" | "failed" | "relink"> => {
    if (!allowed(user.login)) return "relink";
    const age = Date.now() - Date.parse(user.repos_synced ?? "");
    if (!retryDeadline(user.id) && !user.repos_dirty && age >= 0 && age < (write ? 5_000 : REPO_MAX_AGE) && !(write && db.githubToken(user.id))) return "ok";
    const read = !write && allowGrace;
    if (read && user.repos_outage && !user.repos_dirty && retries.has(user.id) && age >= 0 && age < REPO_READ_GRACE) return "ok";
    const result = await refreshRepos(user.id, user.github_id, false);
    const current = db.user(user.id);
    if (!current || !allowed(current.login)) return "relink";
    if (result !== "unavailable") {
      if (result !== "ok") db.sql.prepare("update users set repos_outage = 0 where id = ?").run(user.id);
      return result;
    }
    const confirmedAge = Date.now() - Date.parse(current.repos_synced ?? "");
    if (!read || !(confirmedAge >= 0 && confirmedAge < REPO_READ_GRACE) || !db.githubToken(user.id)) return "failed";
    db.sql.prepare("update users set repos_outage = 1 where id = ?").run(user.id);
    if (!retries.has(user.id)) {
      const timer = setTimeout(() => {
        retries.delete(user.id);
        const latest = db.user(user.id);
        if (latest?.repos_outage) void access(latest).catch((err: Error) => logError("repository access retry", err));
      }, 60_000);
      retries.set(user.id, timer.unref());
    }
    return "ok";
  };

  const grantCheckMessage = (userId: number) => {
    const until = retryDeadline(userId);
    return until ? `GitHub is limiting your account right now; try again after ${new Date(until).toISOString()}.` : GRANT_CHECK_MESSAGE;
  };

  const requireAccess = async (user: User, write: boolean) => {
    if (liteUser) return;
    const result = await access(user, write);
    if (result === "relink") throw new HttpError(401, "Sign in with GitHub again to check repository access.");
    if (result !== "ok") throw new HttpError(503, grantCheckMessage(user.id));
  };

  const setupAccessibleProjects = async (user: User) => {
    if (liteUser || await access(user, true) === "ok") db.autoSetup(user.id);
  };

  // Every API call needs the custom header: a cross-site form cannot set it, so it guards against CSRF.
  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/me") return next();
    if (c.req.method !== "GET" && c.req.header("x-gespann") !== "1") throw new HttpError(403, "missing x-gespann header");
    const user = c.get("user");
    if (!user) throw new HttpError(401, "sign in first");
    if (/^\/api\/(projects|repos|runs|releases|boxes|overview)(?:\/|$)/.test(c.req.path)) await requireAccess(user, c.req.method !== "GET");
    return apiBody(c, next);
  });
  const me = (c: Context<Env>) => c.get("user") as User;
  const resolveGrant = grantResolver(db, d.github);
  const project = async (c: Context<Env>, required: ProjectRole = "read", id = c.req.param("id")): Promise<Project> => {
    const repoId = db.project(Number(id))?.repo_id;
    if (repoId && (required !== "read" || !db.user(me(c).id)?.repos_outage)) {
      try {
        await resolveGrant(me(c).id, repoId);
      } catch (err) {
        // A confirmed repository membership suffices to view results while the role lookup is down.
        if (required !== "read" || !(err instanceof GrantCheckError && githubUnavailable(err.cause))) throw err;
      }
    }
    const p = db.project(Number(id));
    const role = p && db.projectRole(me(c).id, p);
    if (!p || !role) throw new HttpError(404, "project not found");
    if (required === "read" && c.req.method !== "GET" && c.req.method !== "HEAD") throw new HttpError(403, "This project action has no write permission assigned.");
    if (required !== "read" && !permits(role, required)) throw new HttpError(403, roleNeeded[required]);
    return p;
  };

  app.get("/healthz", (c) => c.json({ ok: true }));
  if (liteUser) {
    // The volume can have a recent heartbeat from the instance that just stopped.
    // Only accept a beat from after this server and its orchestrator started.
    const started = Number(process.env.LITE_STARTED_MS ?? Date.now());
    const startId = process.env.LITE_START_ID;
    app.get("/readyz", (c) => {
      const ready = orchestratorPresent(db, Date.now(), started) && hostSizeFor(orchestratorState(db), liteUser.login) !== null;
      return c.json({ ok: ready, startId }, ready ? 200 : 503);
    });
  }


  // MCP endpoint for coding agents (Streamable HTTP, stateless): reads runs, reruns a PR and sets a project up. An agent's OAuth sign-in or
  // a personal token from Settings sees the projects its user sees; the ADMIN_TOKEN sees every project.
  app.post("/mcp", async (c) => {
    const origin = c.req.header("origin");
    if (origin && origin !== new URL(config.baseUrl).origin) return c.json({ error: "origin not allowed" }, 403);
    const raw = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
    let viewer: Viewer | null = null;
    // Lite: every request is the local user; the launcher binds the port to 127.0.0.1.
    if (liteUser) viewer = { userId: liteUser.id };
    else if (raw && config.adminToken && raw.length === config.adminToken.length && timingSafeEqual(Buffer.from(raw), Buffer.from(config.adminToken))) viewer = { operator: true };
    else {
      const found = raw ? db.tokenUser(raw) : undefined;
      const user = found && allowed(found.login) ? found : undefined;
      if (user) {
        const result = await access(user);
        if (result === "failed") return c.json({ error: grantCheckMessage(user.id) }, 503);
        if (result !== "ok") return mcpDenied(c, config.baseUrl, `sign in to gespann again (${config.baseUrl}) to check repository access`, true);
        viewer = { userId: user.id, setup: user.token_setup === 1, write: user.token_scope !== "read" };
      }
    }
    if (!viewer) return mcpDenied(c, config.baseUrl, "sign in with OAuth (your agent opens the browser) or send a token from Settings → Agent access", !!raw);
    const bytes = await readBoundedBody(c.req.raw, MCP_BODY_BYTES);
    if (!bytes) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "request body too large" } }, 413);
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
    }
    const deps: McpDeps = {
      resolveGrant,
      db,
      dataDir: config.dataDir,
      baseUrl: config.baseUrl,
      orchestratorUp: () => orchestratorPresent(db),
      signInLimits: config.signInLimits,
      ...(!liteUser && "userId" in viewer ? { beforeWrite: async () => {
        const u = db.user(viewer.userId);
        return !!u && await access(u, true) === "ok";
      } } : {}),
      ...(d.githubReady() ? { pull: (p: Project, pr: number) => readRunSnapshot(d, p, pr), queueRun: (p: Project, pr: PullRequest) => queueRun(d, p, pr, false, true, undefined, "userId" in viewer ? viewer.userId : undefined), installUrl: () => d.github().installUrl() } : {}),
      ...(d.githubReady() && !config.lite && config.branchCheckRepos.length ? { branchChecks: { repos: config.branchCheckRepos, target: (p: Project, input: { branch?: unknown; base?: unknown }) => readBranchTarget(d.github(), p, input) } } : {}),
      ...(liteUser ? { lite: { root: config.liteRoot, ownerId: liteUser.id, codexReady: agentReady } } : {}),
    };
    const out = await mcpRespond(body, viewer, deps);
    return out === null ? c.body(null, 202) : c.json(out);
  });
  // No server-to-client stream and no sessions: GET and DELETE are not offered.
  app.on(["GET", "DELETE"], "/mcp", (c) => {
    c.header("Allow", "POST");
    return c.json({ error: "POST JSON-RPC messages to this endpoint" }, 405);
  });
  mountOAuth(app, { config, db, access: (user) => access(user, false, false), fonts: PAGE_FONTS });
  // Other discovery documents: 404, not the web app.
  app.get("/.well-known/*", (c) => c.json({ error: "not found" }, 404));

  // Operator API for the instance owner (Bearer ADMIN_TOKEN): start and inspect runs without a browser session.
  app.use("/ops/*", async (c, next) => {
    const auth = c.req.header("authorization") ?? "";
    const want = Buffer.from(`Bearer ${config.adminToken}`);
    const got = Buffer.from(auth);
    if (!config.adminToken || want.length !== got.length || !timingSafeEqual(want, got)) return c.json({ error: "not found" }, 404);
    return apiBody(c, next);
  });
  app.post("/ops/users/:githubId/revoke", (c) => {
    const id = Number(c.req.param("githubId"));
    if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, "Enter a numeric GitHub user ID.");
    db.revokeUserAccess(id);
    return c.json({ ok: true });
  });
  app.get("/ops/projects", (c) =>
    c.json(db.allProjects().map((p) => ({ id: p.id, repo: p.repo, setup: p.setup, active: p.active, sandboxes: db.slots(p.id).map((s) => ({ id: s.sandbox_id, job: s.job_id })), criteria: p.criteria, runs: db.runs(p.id, 5).map((r) => ({ id: r.id, pr: r.pr, status: r.status, outcome: r.outcome })) }))),
  );
  app.post("/ops/projects/:id/runs", async (c) => {
    const p = db.project(Number(c.req.param("id")));
    if (!p) throw new HttpError(404, "project not found");
    if (p.source) throw new HttpError(409, "a local repository is tested through the MCP tool verify");
    const { pr } = await c.req.json<{ pr: number }>();
    return c.json({ runId: await queueCurrentRun(d, p, pr) });
  });
  app.post("/ops/projects/:id/suggest", (c) => {
    const p = db.project(Number(c.req.param("id")));
    if (!p) throw new HttpError(404, "project not found");
    db.enqueue(p.id, "suggest");
    return c.json({ ok: true });
  });
  app.get("/ops/runs/:id", (c) => {
    const run = db.run_(Number(c.req.param("id")));
    if (!run) throw new HttpError(404, "run not found");
    const job = db.jobs(run.project_id, 500).find((j) => j.run_id === run.id);
    return c.json(filterEvidence({ ...run, verdict: run.verdict ? JSON.parse(run.verdict) : null, files: JSON.parse(run.files), job: job ? { status: job.status, error: job.error, log: job.log } : null }, db.evidence(run.id)));
  });
  app.get("/ops/projects/:id/jobs", (c) => {
    const projectId = Number(c.req.param("id"));
    return c.json(db.jobs(projectId, 20).map((job) => filterEvidence(job, job.run_id ? db.evidence(job.run_id) : db.projectEvidence(projectId, job.id))));
  });

  app.get("/api/me", (c) => {
    const u = c.get("user");
    let installUrl: string | null = null;
    if (d.githubReady()) installUrl = d.github().installUrl();
    // An instance that sends mail asks a user without an address for one, once, right after sign-in.
    const askEmail = !!u && !!d.mailer?.sends && !u.email && !u.email_pending;
    const signIn = d.githubReady() ? methods.map((m) => ({ id: m.id, label: m.label })) : [];
    const support = config.supportEmail ?? supportEmail(d.module?.support);
    return c.json({ user: u ? { login: u.login, avatar: u.avatar } : null, githubReady: d.githubReady(), installUrl, ...(config.lite ? { lite: true } : {}), links: u ? (d.module?.links ?? []) : [], askEmail, signIn, ...(support ? { support } : {}) });
  });

  app.post("/api/logout", (c) => {
    const sid = c.get("session");
    if (sid) db.deleteSession(sid);
    deleteCookie(c, "gs", { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/api/settings", (c) => {
    const codex = db.codex(me(c).id);
    const agent = db.agent(me(c).id);
    const linear = db.linear(me(c).id);
    const jira = db.jira(me(c).id);
    // Where each account is during a test, by this installation's configuration (docs/access.md).
    const { present, now } = readBeats(db);
    const placement = (account: "key" | "other" | "endpoint") => sandboxPlacement(present, me(c).login, account, now);
    const relayable = (a: (typeof KEY_AGENTS)[number], label: string | null) =>
      (a === "claude" && !label?.startsWith("Claude subscription token")) || (a === "grok" && !!label?.startsWith("xAI key"));
    return c.json({
      agent: agent?.agent ?? "codex",
      openrouter: { connected: !!agent?.openrouter, label: agent?.openrouter_label ?? null, model: agent?.openrouter_model ?? null, ...(agent?.openrouter ? { sandbox: placement("key") } : {}) },
      keyAgents: KEY_AGENTS.map((a) => {
        const row = agent?.[a] ?? { connected: false, label: null, model: null, login: null };
        return { ...KEY_AGENT_INFO[a], ...row, ...(row.connected ? { sandbox: placement(relayable(a, row.label) ? "key" : "other") } : {}) };
      }),
      linear: { workspace: linear?.linear_key && linear.linear_workspace ? JSON.parse(linear.linear_workspace) : null },
      jira: { site: jira?.jira_token && jira.jira_site ? (JSON.parse(jira.jira_site) as JiraSite) : null },
      codex: {
        state: config.codexEndpoint ? "connected" : (codex?.codex_state ?? "none"),
        account: config.codexEndpoint ? "own endpoint" : (codex?.codex_account ?? null),
        /** Codex runs against CODEX_BASE_URL: nothing to sign in or out of here. */
        endpoint: config.codexEndpoint,
        model: codex?.codex_model ?? null,
        // The instance's own endpoint: keyless only while a current orchestrator that knows says so.
        sandbox: placement(config.codexEndpoint ? "endpoint" : "other"),
        models: CODEX_MODELS,
        login: codex?.codex_login ? JSON.parse(codex.codex_login) : null,
      },
    });
  });

  app.get("/api/settings/mail", (c) => {
    const u = db.user(me(c).id) as User;
    const rules = alertRules(db, u.id);
    return c.json({
      sends: !!d.mailer?.sends,
      email: u.email ?? null,
      source: u.email_source ?? null,
      pending: u.email_pending ?? null,
      maxAfter: ALERT_MAX_AFTER,
      kinds: ALERT_KINDS.map((k) => ({ id: k.id, label: k.label, description: k.description, streak: k.group !== "report", ...rules.find((r) => r.id === k.id) })),
    });
  });

  // An address the user types counts only once they open the link mailed to it.
  app.post("/api/settings/email", async (c) => {
    if (!d.mailer?.sends) throw new HttpError(409, "this instance sends no mail");
    const { email } = await c.req.json<{ email?: unknown }>();
    const address = String(email ?? "").trim();
    if (!validEmail(address)) throw new HttpError(400, "that is not an email address");
    const u = db.user(me(c).id) as User;
    if (u.email?.toLowerCase() === address.toLowerCase()) {
      db.setPendingEmail(u.id, null);
      return c.json({ ok: true, confirmed: true });
    }
    db.setPendingEmail(u.id, address);
    await d.mailer.send(confirmMail(config.baseUrl, config.sessionSecret, u, address)).catch((err: Error) => {
      throw new HttpError(409, `the confirmation mail could not be sent: ${err.message.slice(0, 200)}`);
    });
    return c.json({ ok: true, confirmed: false });
  });

  app.post("/api/settings/email/cancel", (c) => {
    db.setPendingEmail(me(c).id, null);
    return c.json({ ok: true });
  });

  app.post("/api/settings/alerts", async (c) => {
    const { id, on, after } = await c.req.json<{ id?: unknown; on?: unknown; after?: unknown }>();
    if (!ALERT_KINDS.some((k) => k.id === id)) throw new HttpError(400, "unknown kind of mail");
    if (typeof on !== "boolean") throw new HttpError(400, "on: true or false");
    if (typeof after !== "number" || !Number.isInteger(after) || after < 1 || after > ALERT_MAX_AFTER) throw new HttpError(400, `after: a whole number from 1 to ${ALERT_MAX_AFTER}`);
    db.setAlertRule(me(c).id, { category: String(id), on: on ? 1 : 0, after });
    return c.json({ ok: true });
  });

  // The link in the confirmation mail. It carries its own proof, so it works in another browser too.
  app.get("/email/confirm", (c) => {
    const t = readConfirmToken(config.sessionSecret, c.req.query("t") ?? "");
    if (!t || !db.confirmEmail(t.userId, t.email)) return c.redirect("/settings?email=stale#mail");
    return c.redirect("/settings?email=confirmed#mail");
  });

  // The server module's first-run steps (e.g. a plan). A module that fails costs only its own steps.
  app.get("/api/first-run", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ steps: await firstRunFor(d.module, { id: me(c).id, login: me(c).login }) });
  });

  // The server module's cards. A module that fails costs only its own cards, not the page.
  app.get("/api/settings/sections", async (c) => {
    // Per-user plan and usage: never from a cache.
    c.header("Cache-Control", "no-store");
    const m = d.module;
    if (!m?.settings) return c.json({ sections: [] });
    try {
      // A section may list the user's projects (helpers.projects): wait for the same grant refresh the sidebar's
      // /api/projects starts (one per user at a time, signin.ts), so an expired cache does not hide projects.
      if (!liteUser) await access(me(c));
      return c.json({ sections: await m.settings({ id: me(c).id, login: me(c).login }) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(JSON.stringify({ level: "error", at: `${m.name} settings`, message }));
      return c.json({ sections: [], error: `${m.name} could not load: ${message}` });
    }
  });

  // Linear: a personal API key (read is enough), checked against Linear before it is kept.
  app.post("/api/settings/linear", async (c) => {
    const body = await c.req.json<{ key?: unknown }>();
    const key = typeof body.key === "string" ? body.key.trim() : "";
    if (!/^lin_api_[A-Za-z0-9]{20,100}$/.test(key)) throw new HttpError(400, "a Linear API key starts with lin_api_ (Linear → Settings → Security & access → Personal API keys)");
    const workspace = await linearWorkspace(key, d.fetch).catch((err: Error) => {
      throw new HttpError(400, `Linear did not accept the key: ${err.message}`);
    });
    db.setLinear(me(c).id, seal(config.sessionSecret, key), JSON.stringify(workspace));
    return c.json({ ok: true, workspace });
  });

  app.post("/api/settings/linear/disconnect", (c) => {
    db.setLinear(me(c).id, null, null);
    return c.json({ ok: true });
  });

  // Jira Cloud (email + API token) or a self-hosted Jira Server / Data Center (personal access token,
  // or username + password), checked against that Jira before it is kept.
  app.post("/api/settings/jira", async (c) => {
    const body = await c.req.json<{ url?: unknown; user?: unknown; token?: unknown }>();
    const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const user = text(body.user);
    if (user.length > 200 || /[\s:]/.test(user)) throw new HttpError(400, "the user is the email of the Jira account, or its username");
    let url: string;
    try {
      url = jiraBaseUrl(text(body.url));
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    const cloud = new URL(url).hostname.toLowerCase().endsWith(".atlassian.net");
    if (cloud && !user) throw new HttpError(400, "Jira Cloud needs the email of the account the API token belongs to");
    // A self-hosted Jira's password (with a username) stays as typed, spaces and all; tokens have none.
    const token = user && !cloud && typeof body.token === "string" ? body.token : text(body.token);
    if (!token.trim() || token.length > 2000 || /[\r\n]/.test(token) || ((cloud || !user) && /\s/.test(token))) {
      throw new HttpError(400, "enter an API token (Jira Cloud) or a personal access token (Jira Server or Data Center)");
    }
    const site = await jiraSite({ url, user, token }, jiraNet(d)).catch((err: Error) => {
      throw new HttpError(400, `Jira did not accept the connection: ${err.message}`);
    });
    db.setJira(me(c).id, { url, user, token: seal(config.sessionSecret, token), site: JSON.stringify(site) });
    return c.json({ ok: true, site });
  });

  app.post("/api/settings/jira/disconnect", (c) => {
    db.setJira(me(c).id, null);
    return c.json({ ok: true });
  });

  // Each sign-in starts a short-lived sandbox: a user may start a few an hour and a day (SIGN_IN_STARTS_PER_*).
  const startSignIn = (c: Context<Env>, agent: "codex" | (typeof SIGN_IN_AGENTS)[number]) => {
    const asked = db.requestDeviceLogin(me(c).id, agent, config.signInLimits);
    if (asked.ok) return c.json({ ok: true });
    const minutes = Math.max(1, Math.ceil((Date.parse(asked.retryAt) - Date.now()) / 60_000));
    const wait = minutes < 90 ? `about ${minutes} minute${minutes === 1 ? "" : "s"}` : `about ${Math.round(minutes / 60)} hours`;
    c.header("Retry-After", String(minutes * 60));
    return c.json({ error: `You started ${asked.limit} sign-ins in the last ${asked.window === "hour" ? "hour" : "24 hours"}, the most this instance allows. Try again in ${wait}.` }, 429);
  };

  app.post("/api/settings/codex/login", (c) => {
    if (!orchestratorPresent(db)) throw new HttpError(409, "the orchestrator is not running, and Codex sign-in needs it; try again in a minute");
    // The orchestrator runs the sign-in for every pending user; one already waiting keeps its sign-in.
    return startSignIn(c, "codex");
  });

  app.post("/api/settings/codex/logout", (c) => {
    db.setCodex(me(c).id, { codex_state: "none", codex_login: null, codex_login_request: null, codex_auth: null, codex_account: null });
    return c.json({ ok: true });
  });

  app.post("/api/settings/codex/model", async (c) => {
    const body = await c.req.json<{ model?: unknown }>();
    const model = typeof body.model === "string" ? body.model.trim() : "";
    if (model && !MODEL_RE.test(model)) throw new HttpError(400, MODEL_HINT);
    db.setCodex(me(c).id, { codex_model: model || null });
    return c.json({ ok: true, model: model || null });
  });

  // Which provider runs the agent of the user's projects. Both stay connected; switching back is one click.
  app.post("/api/settings/agent", async (c) => {
    const body = await c.req.json<{ agent?: unknown }>();
    const agent = AGENT_PROVIDERS.find((p) => p === body.agent);
    if (!agent) throw new HttpError(400, `agent: ${AGENT_PROVIDERS.join(", ")}`);
    db.setAgent(me(c).id, { agent });
    await setupAccessibleProjects(me(c));
    return c.json({ ok: true });
  });

  // The user's own OpenRouter key: checked with OpenRouter once, then kept sealed like a Codex sign-in.
  app.post("/api/settings/openrouter/key", async (c) => {
    const body = await c.req.json<{ key?: unknown }>();
    const apiKey = typeof body.key === "string" ? body.key.trim() : "";
    if (!/^sk-or-[A-Za-z0-9_-]{10,200}$/.test(apiKey)) throw new HttpError(400, "key: an OpenRouter API key starts with sk-or-");
    let label: string;
    try {
      ({ label } = await checkKey(apiKey, f));
    } catch (err) {
      if (err instanceof OpenRouterError) return c.json({ error: err.message }, err.status);
      throw err;
    }
    db.setAgent(me(c).id, { openrouter_key: seal(config.sessionSecret, apiKey), openrouter_label: label });
    await setupAccessibleProjects(me(c));
    return c.json({ ok: true, label });
  });

  app.post("/api/settings/openrouter/logout", (c) => {
    db.setAgent(me(c).id, { openrouter_key: null, openrouter_label: null });
    return c.json({ ok: true });
  });

  app.get("/api/settings/openrouter/models", async (c) => {
    try {
      // A short list to pick from; the field takes any other OpenRouter id.
      return c.json({ models: suggestModels(await openRouterModels()) });
    } catch (err) {
      if (err instanceof OpenRouterError) return c.json({ error: err.message, models: [] }, err.status);
      throw err;
    }
  });

  app.post("/api/settings/openrouter/model", async (c) => {
    const body = await c.req.json<{ model?: unknown }>();
    const model = typeof body.model === "string" ? body.model.trim() : "";
    if (model && !OPENROUTER_MODEL_RE.test(model)) throw new HttpError(400, "model: an OpenRouter model id like vendor/model");
    // The context size lets Codex compact before the model's limit; unknown when OpenRouter does not answer.
    const context = model ? ((await openRouterModels().catch(() => [])).find((m) => m.id === model)?.context ?? null) : null;
    db.setAgent(me(c).id, { openrouter_model: model || null, openrouter_context: context });
    await setupAccessibleProjects(me(c));
    return c.json({ ok: true, model: model || null });
  });

  // Claude Code, Copilot and Grok: the user's own key, checked with its provider once, then kept sealed.
  app.post("/api/settings/agents/:agent/key", async (c) => {
    const agent = c.req.param("agent");
    if (!isKeyAgent(agent)) throw new HttpError(404, "no such agent");
    const body = await c.req.json<{ key?: unknown }>();
    let checked: { key: string; label: string };
    try {
      checked = await checkAgentKey(agent, typeof body.key === "string" ? body.key : "", f);
    } catch (err) {
      if (err instanceof AgentKeyError) return c.json({ error: err.message }, err.status);
      throw err;
    }
    // A pasted key ends a sign-in still waiting for its code, so that sign-in cannot replace it later.
    const signIn = (SIGN_IN_AGENTS as readonly string[]).includes(agent) ? { login_state: null, login: null, login_request: null } : {};
    db.setKeyAgent(me(c).id, agent, { key: seal(config.sessionSecret, checked.key), label: checked.label, ...signIn });
    await setupAccessibleProjects(me(c));
    return c.json({ ok: true, label: checked.label });
  });

  app.post("/api/settings/agents/:agent/logout", (c) => {
    const agent = c.req.param("agent");
    if (!isKeyAgent(agent)) throw new HttpError(404, "no such agent");
    // Only Copilot and Grok have sign-in columns; Grok's sign-in itself goes too.
    const signIn = (SIGN_IN_AGENTS as readonly string[]).includes(agent) ? { login_state: null, login: null, login_request: null } : {};
    db.setKeyAgent(me(c).id, agent, { key: null, label: null, ...signIn, ...(agent === "grok" ? { auth: null } : {}) });
    return c.json({ ok: true });
  });

  // Copilot and Grok sign in with a device code: the orchestrator runs `copilot login` or `grok login` in a
  // short-lived sandbox for every pending user and shows the code here, as for Codex.
  app.post("/api/settings/agents/:agent/login", (c) => {
    const agent = SIGN_IN_AGENTS.find((a) => a === c.req.param("agent"));
    if (!agent) throw new HttpError(404, "no sign-in for this agent");
    if (!orchestratorPresent(db)) throw new HttpError(409, "the orchestrator is not running, and the sign-in needs it; try again in a minute");
    return startSignIn(c, agent);
  });

  app.post("/api/settings/agents/:agent/model", async (c) => {
    const agent = c.req.param("agent");
    if (!isKeyAgent(agent)) throw new HttpError(404, "no such agent");
    const body = await c.req.json<{ model?: unknown }>();
    const model = typeof body.model === "string" ? body.model.trim() : "";
    if (model && !AGENT_MODEL_RE.test(model)) throw new HttpError(400, "model: a model id such as claude-sonnet-5-5");
    db.setKeyAgent(me(c).id, agent, { model: model || null });
    return c.json({ ok: true, model: model || null });
  });

  // Sandboxes: what runs now, how many jobs may run at once, and the sandbox time (the billing basis).
  // The most a user may choose: the host's number, lowered by the server module's cap (e.g. a plan's).
  const ceiling = (u: User) => {
    const host = hostSize(u.login);
    const cap = capFor(d.module, { id: u.id, login: u.login });
    const most = [host, cap?.jobs].filter((n): n is number => typeof n === "number");
    return { host, cap, most: most.length ? Math.min(...most) : null };
  };

  app.get("/api/boxes", (c) => {
    const u = me(c);
    const { host, cap, most } = ceiling(u);
    const own = db.maxJobs(u.id);
    const limit = own === null ? most : most === null ? own : Math.min(own, most);
    const waiting = db.queuedJobs(u.id);
    const noProvider = orchestratorPresent(db) && unservedBy(orchestratorState(db), u.login);
    return c.json({ host, cap, limit, own, noProvider, running: db.runningBoxes(u.id), queued: waiting.sandbox, waitingForChecks: waiting.checks, time: db.boxTime(u.id) });
  });

  app.post("/api/boxes/limit", async (c) => {
    const { limit } = await c.req.json<{ limit?: unknown }>();
    const top = ceiling(me(c)).most ?? 999;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > top) throw new HttpError(400, `limit: a whole number from 1 to ${top}`);
    db.setMaxJobs(me(c).id, limit);
    return c.json({ ok: true });
  });

  app.get("/api/tokens", (c) => c.json({ tokens: db.tokens(me(c).id), mcpUrl: `${config.baseUrl}/mcp`, ...(config.lite ? { lite: true } : {}) }));

  app.post("/api/tokens", async (c) => {
    const { name } = await c.req.json<{ name?: string }>();
    const label = String(name ?? "").trim().slice(0, 60) || "agent";
    if (db.personalTokens(me(c).id) >= 20) throw new HttpError(409, "at most 20 tokens; revoke one first");
    return c.json(db.createToken(me(c).id, label));
  });

  app.post("/api/tokens/:tid/revoke", (c) => {
    db.deleteToken(me(c).id, Number(c.req.param("tid")));
    return c.json({ ok: true });
  });

  app.get("/api/projects", (c) => {
    const projects = db.projects(me(c).id).map((p) => {
      const r = db.runs(p.id, 1)[0];
      // Only what the list shows. A run's texts (title, error, verdict) need the evidence filter, so they stay out.
      // `conflict` says only that there is one, not in which files.
      const last = r && { id: r.id, pr: r.pr, branch: r.branch, status: r.status, outcome: r.outcome, conflict: r.conflict && "[]", created: r.created, started: r.started };
      return { id: p.id, repo: p.repo, source: p.source, default_branch: p.default_branch, setup: p.setup, active: p.active, ...(last ? { last } : {}) };
    });
    return c.json({ projects });
  });

  // The sidebar's "Needs a look": what wants a person now, across the user's projects (attention.ts).
  app.get("/api/attention", (c) => c.json(attention(db, me(c).id)));
  // What gespann found across the user's projects, per week (overview.ts). Same projects as "Needs a look".
  app.get("/api/overview", (c) => c.json(overview(db, db.projects(me(c).id), overviewWeeks(c.req.query("weeks")))));

  // Repositories come from what GitHub reported for this user at sign-in; installing the app on more
  // repositories sends the user through sign-in again (the app's setup URL), which refreshes the list.
  app.get("/api/repos", (c) => {
    const groups = new Map<number, { account: string; installation: number; repos: { id: number; full_name: string; private: boolean; canAdd: boolean | null; project: number | null }[] }>();
    for (const r of db.repos(me(c).id)) {
      const g = groups.get(r.installation_id) ?? { account: r.account, installation: r.installation_id, repos: [] };
      g.repos.push({ id: r.repo_id, full_name: r.full_name, private: !!r.private, canAdd: r.role === null ? null : r.role === "manage", project: db.projectByRepoId(r.repo_id)?.id ?? null });
      groups.set(r.installation_id, g);
    }
    return c.json({ groups: [...groups.values()], macos_available: servesMacos(orchestratorState(db)) });
  });

  app.post("/api/projects", async (c) => {
    const body = await c.req.json<{ installation: number; repo: number; platform?: unknown }>();
    // Chosen here, because adding a project starts its setup at once, in a sandbox of its platform.
    const platform = body.platform ?? "linux";
    if (platform !== "linux" && platform !== "macos") throw new HttpError(400, "platform: linux or macos");
    if (Number.isSafeInteger(body.repo)) await resolveGrant(me(c).id, body.repo);
    const repo = db.repos(me(c).id).find((r) => r.repo_id === body.repo && r.installation_id === body.installation);
    if (!repo) throw new HttpError(404, "you have no access to that repository through the app");
    const existing = db.projectByRepoId(repo.repo_id);
    if (!existing && repo.role !== "manage") throw new HttpError(403, roleNeeded.add);
    if (!existing && platform === "macos" && !servesMacos(orchestratorState(db))) throw new HttpError(409, NO_MACOS);
    const id = existing?.id ?? db.createProject({ owner_id: me(c).id, installation_id: repo.installation_id, repo: repo.full_name, repo_id: repo.repo_id, default_branch: repo.default_branch, private: !!repo.private, platform });
    // Adding the project asks for its first setup: recorded, so that setup's list counts as the owner's approval
    // (db.settleFirstSetup, docs/access.md#who-approves-the-list).
    if (!existing) {
      db.updateProject(id, { setup_request_by: me(c).id });
      db.autoSetup(me(c).id);
    }
    return c.json({ id });
  });

  /**
   * The project's outside services (docs/access.md): each the recipe fakes, with whether a key is stored,
   * plus keys stored for a service the recipe no longer lists. Never a key.
   */
  const accessOf = (p: Project) => {
    const listed = savedAccess(p) ?? [];
    const stored = new Map(db.accessKeys(p.id).map((k) => [k.name, k]));
    const key = (name: string) => {
      const k = stored.get(name);
      return k ? { hint: k.hint, updated: k.updated } : null;
    };
    return [
      ...listed.map((a) => ({ name: a.name, about: a.about, paths: a.paths, listed: true, key: key(a.name), ...(a.proxy ? { proxy: { live: a.proxy.live, budget: a.proxy.budget, upstream: a.proxy.upstream } } : {}) })),
      ...[...stored.values()].filter((k) => !listed.some((a) => a.name === k.name)).map((k) => ({ name: k.name, about: "", paths: [] as string[], listed: false, key: key(k.name) })),
    ];
  };

  /**
   * What the Setup page shows about the approved access list (docs/access.md#who-approves-the-list): where it
   * came from, its entries with the hosts their keys go to, a proposal that differs from it, and whether an
   * older worker still lets each pull request's recipe decide. Never a key.
   */
  const accessPolicyOf = (p: Project) => {
    const entry = (a: Access) => ({
      name: a.name,
      about: a.about,
      paths: a.paths,
      hosts: a.proxy ? [hostOf(a.proxy.upstream)] : [],
      ...(a.proxy ? { proxy: { upstream: a.proxy.upstream, url: a.proxy.url, auth: a.proxy.auth, live: a.proxy.live, budget: a.proxy.budget, ready: a.proxy.ready ?? null } } : {}),
    });
    const carried = !!p.access_origin?.startsWith("carried");
    return {
      origin: p.access_origin,
      by: p.access_by !== null && (p.access_origin === "manager" || p.access_origin === "first-setup") ? (db.user(p.access_by)?.login ?? null) : null,
      at: p.access_at,
      /** Where the server can tell: a repair on a pull request, not setup, last wrote the carried-over recipe. */
      repair: p.access_origin === "carried-repair",
      entries: p.access_recipe ? approvedSaved(p).map(entry) : null,
      confirm: carried && p.access_recipe ? { token: recipeToken(p.access_recipe) } : null,
      proposed: accessPending(p) && p.recipe ? { token: recipeToken(p.recipe), entries: (savedAccess(p) ?? []).map(entry) } : null,
      first_setup: db.firstSetupPending(p.id),
      legacy_worker: legacyWorker(db) ? LEGACY_WORKER : null,
    };
  };

  /**
   * The building block catalog (docs/kits.md), what the team chose for each and what the recipe uses now.
   * `chosen` leaves out blocks the setup decides on.
   */
  const kitsOf = (p: Project) => {
    let used: { kit: string; options: Record<string, string>; provides: string[] }[] = [];
    try {
      used = p.recipe ? parseRecipe(p.recipe).uses.map((u) => ({ kit: u.kit, options: u.options, provides: u.provides })) : [];
    } catch {
      // an unreadable recipe uses none
    }
    return { catalog: catalog(), chosen: kitChoices(p.kits), used };
  };

  // clip: the run has change.mp4, the part of its recording that shows what the PR changes.
  const runRows = (projectId: number, runs: Run[]) => {
    const ciWait = db.runsWaitingForChecks(projectId);
    return runs.map((r) => {
      const filter = db.evidence(r.id);
      const safe = filterEvidence(r, filter);
      for (const key of ["verdict", "progress", "files", "conflict", "tracker_context", "ci_failed"] as const) {
        if (r[key]) Object.assign(safe, { [key]: JSON.stringify(filterEvidence(JSON.parse(r[key]!), filter, key === "verdict" ? "judged" : key === "progress" ? "progress" : "metadata")) });
      }
      const stop = proofStop(r);
      const pubErr = db.publicationError(r.id);
      return {
        ...safe,
        ...(stop ? { proof_stop: filterEvidence(stop, filter, "values") } : {}),
        publicationError: pubErr ? filter(pubErr) : pubErr,
        waitingForChecks: ciWait.has(r.id),
        clip: (JSON.parse(r.files) as string[]).includes("change.mp4"),
      };
    });
  };

  app.get("/api/projects/:id", async (c) => {
    // A first setup that ended since the last look becomes the approved list now (db.settleFirstSetup).
    db.settleFirstSetup((await project(c)).id);
    const p = await project(c);
    const { codex_login: _unused, codex: _old, tracker_policy: policy, jira_legacy_scope: legacyScope, ...rest } = p;
    const owner = db.codex(p.owner_id);
    const agent = db.agent(p.owner_id);
    const savedPolicy = readTrackerPolicy(policy);
    const jira = p.source ? null : db.jira(p.owner_id);
    const legacyProjects = legacyJiraProjects(legacyScope, jira?.jira_token ? jira.jira_url : null);
    const trackerPolicy = { ...savedPolicy, jiraProjects: [...new Set([...savedPolicy.jiraProjects, ...legacyProjects])] };
    const projectFilter = db.projectEvidence(p.id);
    const policyView = accessPolicyOf(p);
    const kitsView = kitsOf(p);
    const rawAgentModel = agent && isKeyAgent(agent.agent) ? agent[agent.agent].model : null;
    return c.json({
      ...rest,
      setup_error: rest.setup_error ? projectFilter(rest.setup_error) : rest.setup_error,
      recipe: rest.recipe ? projectFilter(rest.recipe) : rest.recipe,
      access_recipe: rest.access_recipe ? projectFilter(rest.access_recipe) : rest.access_recipe,
      notes: rest.notes ? projectFilter(rest.notes) : rest.notes,
      criteria: rest.criteria ? projectFilter(rest.criteria) : rest.criteria,
      suggestion: rest.suggestion ? projectFilter(rest.suggestion) : rest.suggestion,
      model: rest.model ? projectFilter(rest.model) : rest.model,
      sandbox_id: rest.sandbox_id ? projectFilter(rest.sandbox_id) : rest.sandbox_id,
      codex: config.codexEndpoint ? "connected" : (owner?.codex_state ?? "none"),
      codex_account: config.codexEndpoint ? "own endpoint" : (owner?.codex_account ? projectFilter(owner.codex_account) : null),
      codex_model: owner?.codex_model ? projectFilter(owner.codex_model) : null,
      agent: agent?.agent ?? "codex",
      agent_ready: agentReady(p.owner_id),
      openrouter_model: agent?.openrouter_model ? projectFilter(agent.openrouter_model) : null,
      /** The model of Claude Code, Copilot or Grok when the owner runs one of them; null: the CLI's default. */
      agent_model: rawAgentModel ? projectFilter(rawAgentModel) : null,
      role: db.projectRole(me(c).id, p),
      own: p.owner_id === me(c).id,
      default_checks: DEFAULT_CHECKS,
      viewports: viewportsOf(p.viewports).map((v) => v.id),
      viewport_presets: VIEWPORTS,
      /** The instance runs macOS sandboxes (the orchestrator says so); without them a macOS project's jobs wait. */
      macos_available: servesMacos(orchestratorState(db)),
      branches: filterEvidence(projectBranches(p), projectFilter, "values"),
      recipe_branches: filterEvidence(recipeTrigger(p.recipe)?.branches ?? [], projectFilter, "values"),
      proof: existsSync(join(config.dataDir, "projects", String(p.id), "setup-proof.png")),
      access: filterEvidence(accessOf(p), projectFilter, "values"),
      access_policy: {
        ...policyView,
        entries: policyView.entries ? filterEvidence(policyView.entries, projectFilter, "values") : null,
        proposed: policyView.proposed ? { ...policyView.proposed, entries: filterEvidence(policyView.proposed.entries, projectFilter, "values") } : null,
      },
      kits: { ...kitsView, used: filterEvidence(kitsView.used, projectFilter, "values") },
      trackerPolicy: p.owner_id === me(c).id ? filterEvidence(trackerPolicy, projectFilter, "values") : null,
      trackerNotice: jira && jira.jira_url && jira.jira_token && !trackerPolicy.jiraProjects.length
        ? "Jira is connected. To read issues without a Jira remote link, add their project keys in Setup → Tracker access → Jira project keys."
        : null,
      hasLegacyJiraProjects: legacyProjects.length > 0,
      /** The outgoing webhook without its URL path or secret; null when there is none. */
      webhook: filterEvidence(webhookView(db.webhook(p.id)), projectFilter, "values"),
      runs: runRows(p.id, db.runs(p.id)),
      /** All of the project's runs by how they ended, so the list can say how many it does not show yet. */
      run_counts: db.runCounts(p.id),
      closed: db.closedPrs(p.id),
      jobs: db.jobs(p.id, 30).map((j) =>
        filterEvidence({ ...j, log: j.kind === "run" ? "" : j.log }, j.run_id ? db.evidence(j.run_id) : db.projectEvidence(p.id, j.id))),
    });
  });

  // Older runs and filtered runs for the runs list, newest first; the project above carries the newest 50.
  app.get("/api/projects/:id/runs", async (c) => {
    const p = await project(c);
    const result = c.req.query("result") || undefined;
    // The words of web/src/runs.ts `result`.
    if (result && !/^(running|queued|pass|fail|blocked|skip|conflict|error|cancelled)$/.test(result)) throw new HttpError(400, "result: one of running, queued, pass, fail, blocked, skip, conflict, error, cancelled");
    const q = (c.req.query("q") ?? "").trim().slice(0, 200) || undefined;
    const before = Number(c.req.query("before")) || undefined;
    const limit = Math.min(200, Math.max(1, Number(c.req.query("limit")) || 50));
    const page = db.runsPage(p.id, { before, result, q, limit });
    return c.json({ runs: runRows(p.id, page.runs), more: page.more, counts: db.runCounts(p.id, q) });
  });

  // The weekly report (report.ts): `week` is any day of the week, default the current one.
  app.get("/api/projects/:id/report", async (c) => {
    const p = await project(c);
    const week = c.req.query("week") ?? weekOf(Date.now());
    if (!validDate(week)) throw new HttpError(400, "week must be a date (YYYY-MM-DD)");
    return c.json(weeklyReport(db, p, week));
  });

  app.get("/api/projects/:id/setup-proof.png", async (c) => sendFile(c, join(config.dataDir, "projects", String((await project(c)).id), "setup-proof.png"), "private, no-store"));

  app.post("/api/projects/:id/suggest", async (c) => {
    const p = await project(c, "manage");
    if (!agentReady(p.owner_id)) throw new HttpError(409, CONNECT_TESTER);
    if (!db.jobs(p.id).some((j) => j.kind === "suggest" && (j.status === "queued" || j.status === "running"))) db.enqueue(p.id, "suggest");
    return c.json({ ok: true });
  });

  app.post("/api/projects/:id/suggestion/dismiss", async (c) => {
    db.updateProject((await project(c, "manage")).id, { suggestion: null });
    return c.json({ ok: true });
  });

  app.post("/api/projects/:id/criteria", async (c) => {
    const body = await c.req.json<{ criteria?: string; model?: string }>();
    const p = await project(c, "manage");
    const model = String(body.model ?? "").trim();
    if (model && !MODEL_RE.test(model)) throw new HttpError(400, MODEL_HINT);
    db.updateProject(p.id, { criteria: String(body.criteria ?? "").slice(0, 8000), model: model || null, suggestion: null });
    return c.json({ ok: true });
  });

  app.post("/api/projects/:id/viewports", async (c) => {
    const body = await c.req.json<{ viewports?: unknown }>();
    const p = await project(c, "manage");
    if (!Array.isArray(body.viewports)) throw new HttpError(400, "viewports: a list of screen sizes");
    const unknown = body.viewports.filter((id) => !VIEWPORTS.some((v) => v.id === id));
    if (unknown.length) throw new HttpError(400, `viewports: unknown size ${unknown.map(String).join(", ")}`);
    db.updateProject(p.id, { viewports: viewportsOf(body.viewports.join(",")).map((v) => v.id).join(",") });
    return c.json({ ok: true });
  });

  app.post("/api/projects/:id/platform", async (c) => {
    const body = await c.req.json<{ platform?: unknown }>();
    const p = await project(c, "manage");
    const platform = body.platform;
    if (platform !== "linux" && platform !== "macos") throw new HttpError(400, "platform: linux or macos");
    if (platform === p.platform) return c.json({ ok: true });
    // The recipe was written for the other platform: the next setup starts over in a sandbox of the new one.
    if (!db.switchPlatform(p.id, platform)) throw new HttpError(409, "wait until the project's jobs have ended, then switch");
    rmSync(join(config.dataDir, "projects", String(p.id), "setup-proof.png"), { force: true });
    return c.json({ ok: true });
  });

  // A key for one outside service: kept sealed, shown never again; only the owner, whose runs use it, sets it.
  app.post("/api/projects/:id/access/:name", async (c) => {
    const body = await c.req.json<{ key?: unknown }>();
    const p = await project(c, "manage");
    const name = c.req.param("name");
    if (!ACCESS_NAME_RE.test(name) || name.startsWith("GESPANN_")) throw new HttpError(400, "name: an environment variable in upper case (A-Z, 0-9, _)");
    const key = typeof body.key === "string" ? body.key.trim() : "";
    if (!key) throw new HttpError(400, "key: paste the key");
    // run.ts keeps keys of 8 characters or more out of logs; shorter values are no keys.
    if (key.length < 8) throw new HttpError(400, "key: at least 8 characters");
    if (key.length > 16_000) throw new HttpError(400, "key: at most 16000 characters");
    const hint = key.length >= 16 ? `…${key.slice(-4)}` : "…";
    db.setAccessKey(p.id, name, seal(config.sessionSecret, key), hint);
    return c.json({ ok: true, hint });
  });

  // The approved access list decides which stored keys runs get and where they go, when the default branch has
  // no committed recipe (docs/access.md#who-approves-the-list). Only a manager changes it, and only to the list
  // the page showed: the saved recipe's proposal, or the approved list as it stands (one carried over at the upgrade).
  app.post("/api/projects/:id/access-approve", async (c) => {
    const body = await c.req.json<{ token?: unknown; list?: unknown }>();
    const p = await project(c, "manage");
    if (!managesAccess(db, p, me(c).id)) throw new HttpError(403, "only a project manager (the person who added this project) approves the access list");
    const list = body.list === "approved" ? "approved" : "proposed";
    const recipe = list === "approved" ? p.access_recipe : p.recipe;
    const stale = "the list changed since the page loaded; reload, check it and approve again";
    if (!recipe || body.token !== recipeToken(recipe)) throw new HttpError(409, stale);
    if (!db.approveAccess(p.id, list, recipe, me(c).id)) throw new HttpError(409, stale);
    return c.json({ ok: true });
  });

  app.post("/api/projects/:id/access/:name/remove", async (c) => {
    const p = await project(c, "manage");
    db.deleteAccessKey(p.id, c.req.param("name"));
    return c.json({ ok: true });
  });

  // The repository's branches, offered when the user picks target branches.
  app.get("/api/projects/:id/repo-branches", async (c) => {
    const p = await project(c);
    if (p.source) throw new HttpError(409, "a local repository has no pull requests: verify names the base branch");
    const names = await d.github().branches(p.installation_id, p.repo);
    // The default branch first, the rest as GitHub lists them (by name).
    return c.json({ branches: [p.default_branch, ...names.filter((n) => n !== p.default_branch)] });
  });

  // Target branches: PRs into these are tested. null hands the choice back to the recipe; [] tests PRs into any branch.
  app.post("/api/projects/:id/branches", async (c) => {
    const body = await c.req.json<{ branches?: unknown }>();
    const p = await project(c, "manage");
    if (p.source) throw new HttpError(409, "a local repository has no pull requests: verify names the base branch");
    const list = body.branches === null ? null : Array.isArray(body.branches) ? body.branches.map((b) => String(b).trim()).filter(Boolean) : undefined;
    if (list === undefined) throw new HttpError(400, "branches: a list of branch names, or null to follow the recipe");
    const bad = (list ?? []).filter((b) => !BRANCH_RE.test(b));
    if (bad.length) throw new HttpError(400, `branches: not a branch name: ${bad.join(", ")}`);
    if ((list?.length ?? 0) > MAX_BRANCHES) throw new HttpError(400, `branches: at most ${MAX_BRANCHES}`);
    db.updateProject(p.id, { branches: storeBranches(list) });
    // PRs the gate holds that now go into a branch outside the list are released.
    const updated = db.project(p.id);
    if (updated?.gate) void releaseAll({ db, github: d.github, baseUrl: config.baseUrl }, updated);
    return c.json({ ok: true });
  });

  app.post("/api/projects/:id/setup", async (c) => {
    const p = await project(c, "manage");
    if (!agentReady(p.owner_id)) throw new HttpError(409, CONNECT_TESTER);
    // A manager's setup approves its list while none is approved yet (docs/access.md#who-approves-the-list); any
    // other setup proposes.
    if (p.setup !== "running" && p.setup !== "queued") db.startSetup(p.id, managesAccess(db, p, me(c).id) ? me(c).id : null);
    return c.json({ ok: true });
  });

  app.post("/api/projects/:id/active", async (c) => {
    const { active } = await c.req.json<{ active: boolean }>();
    const p = await project(c, "manage");
    if (active && p.setup !== "ready") throw new HttpError(409, "prepare the environment first");
    db.updateProject(p.id, { active: active ? 1 : 0 });
    return c.json({ ok: true });
  });

  // A building block for the next setup: use it, set it up the project's own way, or let the setup decide.
  app.post("/api/projects/:id/kits", async (c) => {
    const { kit, choice } = await c.req.json<{ kit: string; choice: string }>();
    const p = await project(c, "manage");
    if (typeof kit !== "string" || !isKit(kit)) throw new HttpError(400, `kit: one of ${kitNames().join(", ")}`);
    if (choice !== "use" && choice !== "own" && choice !== "auto") throw new HttpError(400, "choice: use, own or auto");
    // Read again after the body: a second choice saved meanwhile must not be lost.
    const chosen = kitChoices(db.project(p.id)?.kits);
    if (choice === "auto") delete chosen[kit];
    else chosen[kit] = choice;
    db.updateProject(p.id, { kits: Object.keys(chosen).length ? JSON.stringify(chosen) : "" });
    return c.json({ ok: true });
  });

  app.post("/api/projects/:id/tracker-policy", async (c) => {
    const p = await project(c, "manage");
    if (p.owner_id !== me(c).id) throw new HttpError(403, "Only the project owner can choose tracker access.");
    if (p.source) throw new HttpError(409, "Local projects do not read external trackers.");
    try {
      const policy = parseTrackerPolicy(await c.req.json());
      db.updateProject(p.id, { tracker_policy: JSON.stringify(policy), jira_legacy_scope: null });
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    return c.json({ ok: true });
  });

  // The project's outgoing webhook (docs/webhooks.md). Its URL and secret are sealed; the secret is shown once, when it is made.
  app.post("/api/projects/:id/webhook", async (c) => {
    const body = await c.req.json<{ url?: unknown; outcomes?: unknown; newSecret?: unknown }>();
    const p = await project(c, "manage");
    const net = { lookup: d.lookup, allowPrivate: config.webhookAllowPrivate };
    const existing = db.webhook(p.id);
    try {
      const outcomes = body.outcomes === undefined && existing ? (JSON.parse(existing.outcomes) as Outcome[]) : webhookOutcomes(body.outcomes ?? DEFAULT_OUTCOMES);
      let url: string;
      if (body.url === undefined || body.url === "") {
        if (!existing) throw new WebhookError("url: enter the address that receives the webhook");
        url = openStoredSecret(config, existing.url);
      } else {
        url = webhookUrl(body.url, config.webhookAllowPrivate);
        await reachable(url, net);
      }
      const secret = saveWebhook(db, config, p.id, url, outcomes, body.newSecret === true);
      return c.json({ ok: true, ...(secret && { secret }) });
    } catch (err) {
      if (err instanceof WebhookError) throw new HttpError(400, err.message);
      throw err;
    }
  });

  app.post("/api/projects/:id/webhook/remove", async (c) => {
    const p = await project(c, "manage");
    db.deleteWebhook(p.id);
    return c.json({ ok: true });
  });

  app.post("/api/projects/:id/webhook/test", async (c) => {
    const p = await project(c, "manage");
    if (!db.webhook(p.id)) throw new HttpError(409, "add a webhook first");
    try {
      return c.json({ result: await testWebhook({ db, config, fetch: d.fetch }, p) });
    } catch (err) {
      if (err instanceof WebhookBusy) return c.json({ error: err.message }, 429);
      throw err;
    }
  });

  app.post("/api/projects/:id/target-images", async (c) => {
    const { on } = await c.req.json<{ on: boolean }>();
    const p = await project(c, "manage");
    db.updateProject(p.id, { target_images: on ? 1 : 0 });
    return c.json({ ok: true });
  });

  app.post("/api/projects/:id/gate", async (c) => {
    const p = await project(c, "manage");
    if (p.source) throw new HttpError(409, "a local repository has no pull requests to gate");
    const { gate } = await c.req.json<{ gate: unknown }>();
    if (typeof gate !== "boolean" && gate !== "confirmed") throw new HttpError(400, "invalid merge gate mode");
    db.setProjectGate(p.id, gate);
    void reconcileGateReleases({ db, github: d.github, baseUrl: config.baseUrl }, p.id).catch((err: Error) => logError("release gate", err));
    return c.json({ ok: true });
  });

  app.post("/api/projects/:id/runs", async (c) => {
    const p = await project(c, "run");
    if (p.source) throw new HttpError(409, "a local repository is tested through the MCP tool verify");
    if (p.setup !== "ready") throw new HttpError(409, "prepare the environment first");
    const { pr } = await c.req.json<{ pr: number }>();
    if (!Number.isInteger(pr) || pr < 1) throw new HttpError(400, "pr must be a pull request number");
    const runId = await queueCurrentRun(d, p, pr, me(c).id);
    return c.json({ runId });
  });

  app.get("/api/runs/:id", async (c) => {
    const run = db.run_(Number(c.req.param("id")));
    if (!run) throw new HttpError(404, "run not found");
    const p = await project(c, "read", String(run.project_id));
    const job = db.jobOfRun(run.id);
    const files = JSON.parse(run.files) as string[];
    const log = job?.log ?? "";
    const notices = (run.status === "done" || run.status === "failed") && !run.media_cleared ? sizeVideoNotices(log, files) : [];
    const stop = proofStop(run);
    const waitingForChecks = run.status === "queued" && !!job?.not_before && !job.waiting;
    const wait = waitingForChecks ? proofWaitOf(p.recipe, log.trimEnd().split("\n").at(-1)) : null;
    return c.json(filterEvidence({ ...run, ...(stop ? { proof_stop: stop } : {}), ...(wait ? { proof_wait: wait } : {}), role: db.projectRole(me(c).id, p), publicationError: db.publicationError(run.id), history: runHistory(db, p, run), timingPending: job?.status === "running", spans: runSpans(db, run.id), project: { id: p.id, repo: p.repo, ...(p.source ? { source: p.source } : {}) }, verdict: run.verdict ? JSON.parse(run.verdict) : null, files, progress: parseProgress(run.progress), log, sizeVideoNotices: notices, waitingForChecks }, db.evidence(run.id)));
  });

  app.post("/api/runs/:id/rerun", async (c) => {
    const run = db.run_(Number(c.req.param("id")));
    if (!run) throw new HttpError(404, "run not found");
    const p = await project(c, "run", String(run.project_id));
    if (p.source) {
      // The branch as it is in the repository now; a person may rerun as often as they like.
      let t;
      try {
        t = await rereadTarget(p, run);
      } catch (err) {
        if (err instanceof LiteError) throw new HttpError(409, err.message);
        throw err;
      }
      return c.json({ runId: queueLite(db, p, t, run.summary ?? run.title ?? "").run.id });
    }
    if (isBranchCheck(p, run)) throw new HttpError(409, "a branch check has no pull request to test again: the agent asks for it again with the MCP tool check_branch");
    const runId = await queueCurrentRun(d, p, run.pr, me(c).id);
    return c.json({ runId });
  });

  // Release notes: the features merged between two dates, from their tests (releases.ts).
  const releaseOf = async (c: Context<Env>, required: ProjectRole = "read"): Promise<{ r: Release; p: Project }> => {
    const r = db.release(Number(c.req.param("rid")));
    if (!r) throw new HttpError(404, "release notes not found");
    const p = await project(c, required, String(r.project_id));
    const current = db.release(r.id);
    if (!current) throw new HttpError(404, "release notes not found");
    return { r: current, p };
  };
  const writing = (r: Release) => {
    const job = r.job_id ? db.job(r.job_id) : undefined;
    return { writing: job?.status === "queued" || job?.status === "running", error: job?.status === "failed" ? job.error : null };
  };
  const noteUrl = (r: Release) => `${config.baseUrl}/notes/${r.token}`;
  const noteFile = (r: Release) => (file: string) => `${noteUrl(r)}/${encodeURIComponent(file)}`;

  app.get("/api/projects/:id/releases", async (c) => {
    const p = await project(c);
    return c.json({
      role: db.projectRole(me(c).id, p),
      agentReady: agentReady(p.owner_id),
      releases: db.releases(p.id).map((r) => {
        const content = JSON.parse(r.content) as ReleaseContent;
        return { id: r.id, start: r.start_day, end: r.end_day, title: content.title, features: content.features.length, published: r.published, created: r.created, ...writing(r) };
      }),
    });
  });

  app.post("/api/projects/:id/releases", async (c) => {
    const p = await project(c, "run");
    const body = await c.req.json<{ start?: unknown; end?: unknown; instructions?: unknown }>().catch(() => ({}) as Record<string, unknown>);
    if (!validDate(body.start) || !validDate(body.end)) throw new HttpError(400, "start and end must be dates (YYYY-MM-DD)");
    if (body.start > body.end) throw new HttpError(400, "the start date is after the end date");
    const instructions = typeof body.instructions === "string" ? body.instructions.trim().slice(0, LIMITS.instructions) : "";
    const plan = planRelease(db, p.id, p.repo, body.start, body.end);
    if (!plan.content.features.length && !plan.content.others.length) throw new HttpError(409, `no pull request of ${p.repo} was merged between ${body.start} and ${body.end}`);
    const id = db.createRelease({ project_id: p.id, token: randomBytes(16).toString("hex"), start_day: body.start, end_day: body.end, instructions, content: JSON.stringify(plan.content) });
    try {
      db.updateRelease(id, { content: JSON.stringify(copyMedia(config.dataDir, id, plan)) });
    } catch (err) {
      // No notes that point at media that were never copied.
      db.deleteRelease(id);
      removeMedia(config.dataDir, id);
      throw err;
    }
    if (agentReady(p.owner_id) && plan.content.features.length) db.enqueueRelease(p.id, id);
    return c.json({ id });
  });

  app.get("/api/releases/:rid", async (c) => {
    const { r, p } = await releaseOf(c);
    const { token: _t, content, ...rest } = r;
    return c.json({ ...rest, role: db.projectRole(me(c).id, p), ...writing(r), content: JSON.parse(content) as ReleaseContent, project: { id: p.id, repo: p.repo }, agentReady: agentReady(p.owner_id), url: r.published ? noteUrl(r) : null });
  });

  app.get("/api/releases/:rid/media/:file{[A-Za-z0-9._-]+}", async (c) => {
    const { r } = await releaseOf(c);
    const file = c.req.param("file");
    if (!mediaOf(JSON.parse(r.content) as ReleaseContent).has(file)) return c.text("Not found", 404);
    return sendFile(c, join(releaseDir(config.dataDir, r.id), file), "private, no-cache");
  });

  // Each handler reads its body before it loads the notes, so it changes the notes it just checked.
  app.post("/api/releases/:rid", async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const { r } = await releaseOf(c, "run");
    if (writing(r).writing) throw new HttpError(409, "the agent is still writing these notes");
    let next: ReleaseContent;
    try {
      next = applyEdit(JSON.parse(r.content) as ReleaseContent, body);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    db.updateRelease(r.id, { content: JSON.stringify(next) });
    return c.json({ ok: true });
  });

  app.post("/api/releases/:rid/write", async (c) => {
    const body = await c.req.json<{ instructions?: unknown }>().catch(() => ({}) as Record<string, unknown>);
    const { r, p } = await releaseOf(c, "run");
    if (!agentReady(p.owner_id)) throw new HttpError(409, CONNECT_TESTER);
    if (writing(r).writing) return c.json({ ok: true });
    if (typeof body.instructions === "string") db.updateRelease(r.id, { instructions: body.instructions.trim().slice(0, LIMITS.instructions) });
    db.enqueueRelease(p.id, r.id);
    return c.json({ ok: true });
  });

  app.post("/api/releases/:rid/publish", async (c) => {
    const { on } = await c.req.json<{ on?: unknown }>().catch(() => ({ on: undefined }));
    const { r } = await releaseOf(c, "run");
    if (typeof on !== "boolean") throw new HttpError(400, "on must be true or false");
    if (on && writing(r).writing) throw new HttpError(409, "the agent is still writing these notes");
    db.updateRelease(r.id, { published: on ? (r.published ?? new Date().toISOString()) : null });
    return c.json({ ok: true, url: on ? noteUrl(r) : null });
  });

  app.post("/api/releases/:rid/delete", async (c) => {
    const { r } = await releaseOf(c, "manage");
    if (r.job_id && writing(r).writing) db.cancelJob(r.job_id);
    db.deleteRelease(r.id);
    removeMedia(config.dataDir, r.id);
    return c.json({ ok: true });
  });

  // Published notes: public to everyone with the link, gone again when unpublished.
  const published = (c: Context<Env>) => {
    const r = db.releaseByToken(c.req.param("token") ?? "");
    return r?.published ? r : undefined;
  };
  app.get("/notes/:token{[0-9a-f]{32}}", (c) => {
    const r = published(c);
    if (!r) return c.text("Not found", 404);
    return c.html(releasePage(JSON.parse(r.content) as ReleaseContent, periodOf(r.start_day, r.end_day), noteFile(r), `${noteUrl(r)}/notes.md`, PAGE_FONTS));
  });
  app.get("/notes/:token{[0-9a-f]{32}}/notes.md", (c) => {
    const r = published(c);
    if (!r) return c.text("Not found", 404);
    return c.body(releaseMarkdown(JSON.parse(r.content) as ReleaseContent, noteFile(r)), 200, { "Content-Type": "text/markdown; charset=utf-8" });
  });
  app.get("/notes/:token{[0-9a-f]{32}}/:file{[A-Za-z0-9._-]+}", (c) => {
    const r = published(c);
    const file = c.req.param("file");
    if (!r || !mediaOf(JSON.parse(r.content) as ReleaseContent).has(file)) return c.text("Not found", 404);
    // Asked again each time: an unpublished or deleted page's media stop at once, also in caches.
    return sendFile(c, join(releaseDir(config.dataDir, r.id), file), "no-cache");
  });

  const signedIn = (c: Context<Env>, userId: number) => {
    const sid = randomBytes(32).toString("hex");
    db.createSession(sid, userId, SESSION_DAYS);
    setCookie(c, "gs", sid, { httpOnly: true, secure, sameSite: "Lax", path: "/", maxAge: SESSION_DAYS * 86400 });
    return c.redirect(landingAfterSignIn(c, db, userId));
  };

  // GitHub sign-in.
  // `?link=1`: the "Connect GitHub" step after another sign-in; only such a sign-in links it, and only
  // the pending sign-in it started for.
  app.get("/auth/github", (c) => {
    const state = randomBytes(16).toString("hex");
    const tag = c.req.query("link") ? linkTag(c, config) : null;
    setCookie(c, "gs_oauth", tag ? `${state}.${tag}` : state, { httpOnly: true, secure, sameSite: "Lax", path: "/auth", maxAge: 600 });
    return c.redirect(d.github().authorizeUrl(`${config.baseUrl}/auth/github/callback`, state));
  });
  app.get("/auth/github/callback", async (c) => {
    const [state, tag] = (getCookie(c, "gs_oauth") ?? "").split(".");
    if (!state || c.req.query("state") !== state) return c.redirect("/auth/github");
    deleteCookie(c, "gs_oauth", { path: "/auth" });
    const gh = d.github();
    const token = await gh.exchangeCode(c.req.query("code") ?? "", `${config.baseUrl}/auth/github/callback`);
    const u = await gh.user(token.access);
    if (!allowed(u.login)) return c.redirect("/?closed=1");
    const user = db.upsertUser({ github_id: u.id, login: u.login, name: u.name, avatar: u.avatar_url });
    // Module sign-ins keep the token in afterGithub; GitHub-only instances also need it for access checks.
    if (!methods.length) db.setGithubToken(user.id, seal(config.sessionSecret, JSON.stringify(token)));
    const email = await gh.verifiedEmail(token.access, u.email);
    if (email) db.offerEmail(user.id, email, "github");
    await syncRepos(db, gh, token.access, user.id);
    return afterGithub(c, { config, db, methods }, user.id, token, tag) ?? signedIn(c, user.id);
  });
  // Other ways to sign in, from the server module.
  const { refresh: refreshRepos, retryDeadline } = mountSignIn(app, { config, db, github: d.github, githubReady: d.githubReady, methods, allowed, signedIn });

  // GitHub App creation for this instance (manifest flow), guarded by ADMIN_TOKEN.
  const setupCookie = "gs_setup";
  const setupSeconds = 600;
  const setupPath = (c: Context, path = "/setup") => {
    const params = new URLSearchParams();
    for (const key of ["org", "name"]) {
      const value = c.req.query(key);
      if (value !== undefined) params.set(key, value);
    }
    return params.size ? `${path}?${params}` : path;
  };
  const sameToken = (given: string, expected: string) => {
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const setupSignature = (expires: string) => createHmac("sha256", config.sessionSecret)
    .update(JSON.stringify(["setup", config.adminToken, expires])).digest("base64url");
  const hasSetupSession = (c: Context) => {
    const [, expires, signature] = /^(\d+)\.([\w-]{43})$/.exec(getCookie(c, setupCookie) ?? "") ?? [];
    return !!expires && !!signature && Number(expires) > Date.now() && sameToken(signature, setupSignature(expires));
  };
  const beginSetupSession = (c: Context) => {
    const expires = String(Date.now() + setupSeconds * 1000);
    setCookie(c, setupCookie, `${expires}.${setupSignature(expires)}`, { httpOnly: true, secure, sameSite: "Lax", path: "/setup", maxAge: setupSeconds });
    return c.redirect(setupPath(c), 303);
  };
  const setupPage = (body: ReturnType<typeof html>) =>
    html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>gespann setup</title><style>${raw(SETUP_CSS)}</style></head><body><main>${body}</main></body></html>`;
  const setupSignIn = (c: Context, status: 200 | 401 = 200) => {
    // Browsers send Origin: null on form submissions from a no-referrer page.
    c.header("Referrer-Policy", "same-origin");
    return c.html(setupPage(html`<h1 class="display">gespann setup</h1>${status === 401 ? html`<p class="error" role="alert"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M5.75 5.75l4.5 4.5m0-4.5l-4.5 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>The administrator token was incorrect. Check it and try again.</p>` : ""}
      <form method="post" action="${setupPath(c, "/setup/sign-in")}">
        <label>Administrator token <input type="password" name="token" required></label>
        <button type="submit">Sign in</button>
      </form>`), status);
  };

  app.use("/setup/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    return next();
  });
  app.post("/setup/sign-in", async (c, next) => {
    if (!config.adminToken) return c.text("Not found", 404);
    const origin = c.req.header("origin");
    if (origin && origin !== new URL(config.baseUrl).origin) return c.text("Open /setup on this instance to sign in.", 403);
    return next();
  }, boundedBody(4 * 1024), async (c) => {
    const { token } = await c.req.parseBody();
    return typeof token === "string" && sameToken(token, config.adminToken) ? beginSetupSession(c) : setupSignIn(c, 401);
  });
  app.get("/setup", (c) => {
    if (!config.adminToken) return c.text("Not found", 404);
    const legacy = c.req.query("token");
    if (legacy !== undefined) {
      if (!sameToken(legacy, config.adminToken)) return c.redirect(setupPath(c), 303);
      console.warn("Setup links with ?token= are deprecated and will stop working in the next release. Open /setup and enter the administrator token.");
      return beginSetupSession(c);
    }
    const header = c.req.header("authorization") ?? "";
    if (!sameToken(header, `Bearer ${config.adminToken}`) && !hasSetupSession(c)) return setupSignIn(c);
    const ready = githubApp(config, db);
    if (ready) return c.html(setupPage(html`<h1 class="display">gespann setup</h1><p>GitHub App <a href="https://github.com/apps/${ready.slug}">${ready.slug}</a> is connected.</p><p><a href="/">Open gespann</a></p>`));
    const state = randomBytes(16).toString("hex");
    db.setSetting("setup_state", JSON.stringify({ state, expires: Date.now() + 3600_000 }));
    const org = c.req.query("org");
    const action = `https://github.com/${org ? `organizations/${encodeURIComponent(org)}/settings/apps/new` : "settings/apps/new"}?state=${state}`;
    const manifest = JSON.stringify(appManifest(config.baseUrl, c.req.query("name") ?? "gespann"));
    return c.html(setupPage(html`<h1 class="display">Create the GitHub App</h1><p>GitHub asks you to confirm, then sends you back here.</p><form method="post" action="${action}"><input type="hidden" name="manifest" value="${manifest}"><button type="submit">Create GitHub App</button></form>`));
  });
  app.get("/setup/github/created", async (c) => {
    if (githubApp(config, db)) return c.text("This instance already has a GitHub App.", 409);
    const saved = JSON.parse(db.setting("setup_state") ?? "null") as { state: string; expires: number } | null;
    if (!saved || saved.expires < Date.now() || c.req.query("state") !== saved.state) return c.text("This link expired. Start again at /setup.", 400);
    db.setSetting("setup_state", "null");
    const r = await convertManifest(c.req.query("code") ?? "", f);
    saveGithubApp(config, db, { appId: String(r.id), slug: r.slug, privateKey: r.pem, webhookSecret: r.webhook_secret, clientId: r.client_id, clientSecret: r.client_secret });
    return c.redirect(`https://github.com/apps/${r.slug}/installations/new`);
  });

  // Screenshots and recordings: public behind an unguessable token, so PR comments can embed them.
  app.get("/proof/:token{[0-9a-f]{32}}/:file{[A-Za-z0-9._-]+}", (c) => {
    const run = db.runByToken(c.req.param("token"));
    if (!run) return c.text("Not found", 404);
    const filter = db.evidence(run.id);
    const files = JSON.parse(run.files) as string[];
    const requested = c.req.param("file");
    const current = files.find((name) => filter(name) === requested);
    const file = current ?? previousMediaName(db, run, files, requested);
    if (!file || !/^[a-zA-Z0-9._-]+$/.test(file) || file === "." || file === "..") return c.text("Not found", 404);
    const p = db.project(run.project_id);
    const judged = run.verdict ? JSON.parse(run.verdict) as Judged : null;
    if (!p) return c.text("Not found", 404);
    const path = join(config.dataDir, "runs", String(run.id), file);
    const text = /\.(?:jsonl?|txt|log|diff)$/i.test(file);
    // The unguessable link is shareable for the media the PR comment embeds: the screenshots the verdict
    // names (a check's before picture from the base branch too), the recorder's videos and GIF, and the cut-outs of either per screen size. GitHub and Safari
    // on iOS fetch these without the session cookie. Text files (verdict.json, logs, the recipe patch) are
    // never embedded, so they and every other original require a viewer who can read the project.
    const published = judged?.verdict;
    const shown = (name: string) => RECORDED.has(name) || (!!published && [published.proof, ...published.checks.flatMap((c) => [c.proof, c.before?.proof]), ...(published.goals ?? []).map((g) => g.proof), ...(published.references ?? []).map((r) => r.proof)].some((names) => names?.includes(name)));
    const cut = sizeOfFile(file);
    const listed = !text && (shown(file) || (!!cut && shown(cut.from)));
    if (!listed || trackerTitles(p, run, judged)) {
      if (!current) return c.text("Not found", 404);
      const user = c.get("user");
      if (!user || !db.canSee(user.id, p)) return c.text("Not found", 404);
    }
    // `private, no-cache` keeps CDNs from caching and revalidates access on every check, while avoiding
    // `no-store`, which breaks iOS Safari AVFoundation's byte-range media buffer.
    if (!text) return sendFile(c, path, "private, no-cache");
    if (!existsSync(path)) return c.text("Not found", 404);
    const raw = readFileSync(path, "utf8");
    return new Response(filterArtifact(file, raw, filter), { headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Type": file.endsWith(".json") ? "application/json" : "text/plain; charset=utf-8" } });
  });

  app.post("/github/webhook", async (c) => {
    const gapp = githubApp(config, db);
    if (!gapp) return c.text("not configured", 503);
    const signature = c.req.header("x-hub-signature-256");
    if (!signature || !/^sha256=[0-9a-f]{64}$/.test(signature)) return c.text("bad signature", 401);
    const bytes = await readBoundedBody(c.req.raw, WEBHOOK_BODY_BYTES);
    if (!bytes) return bodyTooLarge(c);
    if (!verifySignature(gapp.webhookSecret, bytes, signature)) return c.text("bad signature", 401);
    const event = c.req.header("x-github-event");
    const body = new TextDecoder().decode(bytes);
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(body) as Record<string, unknown>;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return c.text("expected a JSON object", 400);
    } catch {
      return c.text("bad JSON", 400);
    }
    // Every event that names the repository says whether it is private; it can switch either way.
    const repository = payload.repository as { id?: unknown; private?: unknown } | undefined;
    if (typeof repository?.id === "number" && typeof repository.private === "boolean") db.setRepoPrivate(repository.id, repository.private);
    if (typeof repository?.id === "number") {
      const check = payload.check_run as { head_sha?: unknown; name?: string; app?: { slug?: string } } | undefined;
      if (event === "check_run" && typeof check?.head_sha === "string" && check.name !== CHECK_NAME && check.app?.slug !== gapp.slug &&
          (payload.action === "created" || payload.action === "rerequested" || payload.action === "completed")) {
        db.changedChecks(repository.id, check.head_sha, payload.action === "completed");
      }
      const state = payload.state;
      if (event === "status" && typeof payload.sha === "string" && typeof payload.context === "string" && payload.context !== CHECK_NAME &&
          (state === "pending" || state === "success" || state === "failure" || state === "error")) {
        db.changedChecks(repository.id, payload.sha, state !== "pending");
      }
    }
    if (typeof repository?.id === "number" && db.projectByRepoId(repository.id)
      && (event === "pull_request" || (event === "issue_comment" && issueCommentCommand(payload)))) {
      const id = c.req.header("x-github-delivery") ?? randomBytes(16).toString("hex");
      // GitHub's signature has no time in it: the same signed body could come again under a new delivery ID.
      // Deduplicate on the body itself, within WEBHOOK_KEEP_DAYS; an older event is refused by its own time.
      const age = Date.now() - eventTime(event, payload);
      if (age > WEBHOOK_KEEP_DAYS * 86_400_000) {
        console.error(JSON.stringify({ level: "warn", at: "webhook too old", id, event, days: Math.floor(age / 86_400_000) }));
        return c.json({ ok: true, ignored: "too old" }, 202);
      }
      const holder = db.storeWebhook(id, event, body, createHash("sha256").update(bytes).digest("hex"));
      if (holder !== id) {
        console.error(JSON.stringify({ level: "warn", at: "webhook replay ignored", id, first: holder, event }));
        return c.json({ ok: true, ignored: "duplicate" }, 202);
      }
      const task = processWebhook(d, id).catch((err: Error) => logError("webhook delivery", err));
      d.webhookTask?.(task);
    } else {
      await installationEvent(db, d.github, event, payload);
    }
    return c.json({ ok: true }, 202);
  });

  // The server module's pages come before the React app, so its paths are not client routes.
  d.module?.routes?.(app, {
    user: (c) => {
      const u = (c as Context<Env>).get("user");
      return u ? { id: u.id, login: u.login } : null;
    },
    // The same checks as the project routes above: the /api/* access refresh, then the project's role.
    project: async (c, id, role = "manage") => {
      const u = (c as Context<Env>).get("user");
      if (!u) throw new HttpError(401, "sign in first");
      await requireAccess(u, role !== "read" || c.req.method !== "GET");
      const p = await project(c as Context<Env>, role, String(id));
      return { id: p.id, repo: p.repo };
    },
    projects: (userId, role = "manage") => db.projects(userId).filter((p) => permits(db.projectRole(userId, p), role)).map((p) => ({ id: p.id, repo: p.repo })),
  });

  // The React app: static assets, and index.html for every other GET so client routes work on reload.
  app.get("*", (c) => {
    if (!WEB) return c.text("The web app is not built. Run npm run build.", 503);
    const rel = normalize(c.req.path).replace(/^(\.\.[/\\])+/, "");
    const file = join(WEB, rel);
    if (rel !== "/" && file.startsWith(WEB) && existsSync(file) && extname(file)) return sendFile(c, file, rel.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "public, max-age=300");
    return sendFile(c, join(WEB, "index.html"), "no-cache");
  });

  app.onError((err, c) => {
    const status = err instanceof HttpError ? err.status : err instanceof StaleRunSnapshot ? 409 : err instanceof GrantCheckError ? 503 : 500;
    if (status === 500) {
      console.error(JSON.stringify({ level: "error", path: c.req.path, message: err.message }));
      const u = (c as Context<Env>).get("user");
      try {
        d.module?.serverError?.(err, { route: routePath(c), user: u ? { id: u.id, login: u.login } : null });
      } catch (e) {
        console.error(JSON.stringify({ level: "error", at: `${d.module?.name} serverError`, message: e instanceof Error ? e.message : String(e) }));
      }
    }
    return c.json({ error: err.message }, status);
  });
  return app;
}

const logError = (at: string, err: Error) => console.error(JSON.stringify({ level: "error", at, message: err.message }));

async function processWebhook(d: AppDeps, id: string): Promise<void> {
  const delivery = d.db.takeWebhook(id);
  if (!delivery) return;
  try {
    // A test command may already have queued its run when the server stopped.
    if (!delivery.run_id) {
      const payload = JSON.parse(delivery.body) as Record<string, unknown>;
      const dispatch = () => delivery.event === "pull_request" ? onPullRequest(d, payload, id) : onIssueComment(d, payload, id);
      const reconcile = () => installationEvent(d.db, d.github, delivery.event, payload);
      try {
        await reconcile();
      } catch (err) {
        logError("webhook repository sync", err as Error);
        const repoId = (payload.repository as { id?: number } | undefined)?.id;
        const stored = repoId === undefined ? undefined : d.db.projectByRepoId(repoId);
        const reconnect = new Promise<void>((resolve, reject) => {
          setTimeout(() => void reconcile().then(resolve, reject), 5000).unref();
        }).catch((retryErr: Error) => logError("webhook repository sync retry", retryErr));
        await dispatch().catch(async (dispatchError: unknown) => {
          if (delivery.event !== "pull_request" || !stored) throw dispatchError;
          await reconnect;
          const current = d.db.project(stored.id);
          if (!current?.installation_id || (current.installation_id === stored.installation_id && current.repo === stored.repo)) throw dispatchError;
          await dispatch();
        });
        d.db.finishWebhook(id, delivery.tries);
        return;
      }
      await dispatch();
    }
    d.db.finishWebhook(id, delivery.tries);
  } catch (err) {
    if (d.db.retryWebhook(id, delivery.tries, (err as Error).message)) {
      console.error(JSON.stringify({ level: "error", at: "webhook retries exhausted", id, event: delivery.event }));
    } else {
      logError(`webhook ${delivery.event}`, err as Error);
    }
  }
}

export async function drainWebhooks(d: AppDeps): Promise<void> {
  d.db.pruneWebhooks();
  await Promise.all(d.db.dueWebhooks().map((id) => processWebhook(d, id)));
}

const cancelChecks = async (d: AppDeps, runs: Run[], locked: boolean) => {
  for (const old of runs) {
    await publishRun(d, old.id, locked);
    if (!old.started) logTimings(d.db, old.id);
  }
};

function checkTriggerSettings(db: Db, p: Project): void {
  const current = db.project(p.id);
  if (!current || current.gate !== p.gate || current.branches !== p.branches || current.recipe !== p.recipe) throw new StaleRunSnapshot();
}

async function queueCurrentRun(d: AppDeps, p: Project, pr: number, userId?: number): Promise<number> {
  return withPrLock(p, pr, () => retryRunSnapshot(async () => {
    const project = d.db.project(p.id) ?? p;
    const snapshot = await readRunSnapshot(d, project, pr);
    if (snapshot.state !== "open") throw new HttpError(409, `${project.repo}#${pr} is ${snapshot.state}; gespann tests open pull requests only`);
    return queueRun(d, project, snapshot, false, true, undefined, userId);
  }));
}

async function queueRun(d: AppDeps, p: Project, pr: PullRequest, automatic = false, locked = false, delivery?: string, userId?: number): Promise<number> {
  return (await startRun(d, p, pr, automatic, locked, delivery, userId)).id;
}

/** queueRun, and whether the start joined a run of the head that was already queued or running. */
async function startRun(d: AppDeps, p: Project, pr: PullRequest, automatic = false, locked = false, delivery?: string, userId?: number, goal?: string): Promise<{ id: number; joined: boolean }> {
  // Every start (webhook, comment, Test PR, Rerun, MCP) fetched the PR by the project's stored name:
  // only one of the project's own repository, by id, is tested.
  if (!sameRepository(p, pr)) throw new HttpError(409, `${p.repo}#${pr.number} is not in the project's repository: it was renamed or replaced since gespann connected it`);
  // PR code runs in the project's sandbox next to the agent's sign-in: a fork's head only when
  // a maintainer approved exactly this head (fork.ts).
  const fork = forkGate(d.db, p, pr);
  if (fork.refused) throw new HttpError(409, fork.refused);
  const { run, joined, superseded } = d.db.queueRun({
    project_id: p.id, pr: pr.number, title: pr.title.slice(0, 300), head: pr.head.sha,
    base: pr.base.sha, base_ref: pr.base.ref, token: randomBytes(16).toString("hex"), fork: fork.fork, automatic, goal: goal ?? null,
  }, delivery, () => {
    checkRunSnapshot(d.db, p.id, pr);
    if (userId !== undefined && !d.db.canSee(userId, p)) throw new HttpError(404, "project not found");
    if (automatic) checkTriggerSettings(d.db, p);
  });
  if (!joined) {
    void recordPush(d.db, d.github(), p.installation_id, pr, run.id).catch(() => {});
    await cancelChecks(d, superseded, locked);
    await publishRun(d, run.id, locked);
    if (!automatic && p.gate === 2 && !pr.draft) {
      await applyGate({ db: d.db, github: d.github, baseUrl: d.config.baseUrl }, p, pr).catch((err: Error) => logError("gate", err));
    }
  }
  return { id: run.id, joined };
}

const ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review", "labeled", "unlabeled", "edited", "converted_to_draft"]);


interface Sender {
  id: number;
  login: string;
  type: string;
}

/** A signed event identifies the actor. GitHub decides their repository permission for this delivery. */
async function mayApprove(d: AppDeps, p: Project, actor: Sender): Promise<boolean> {
  if (actor.type !== "User" || !Number.isSafeInteger(actor.id) || actor.id <= 0 || !actor.login) return false;
  try {
    const grant = await d.github().collaboratorPermission(p.installation_id, p.repo, actor.login);
    if (grant.user?.id !== actor.id) return false;
    if (["admin", "write", "maintain"].includes(grant.permission)) return true;
    return ["read", "triage"].includes(grant.permission) && d.db.user(p.owner_id)?.github_id === actor.id;
  } catch (err) {
    logError("GitHub approval permission", err as Error);
    return false;
  }
}

async function onPullRequest(d: AppDeps, payload: Record<string, unknown>, delivery: string): Promise<void> {
  const action = String(payload.action);
  const event = payload.pull_request as PullRequest;
  const repo = payload.repository as { id: number };
  const sender = payload.sender as Sender | undefined;
  if ((action === "closed" || action === "reopened") && event) {
    // Merged or closed: what still waits in the queue for this PR is skipped, not tested, and the
    // PR leaves the open sections of the Runs page. Reopened: it comes back.
    const p = d.db.projectByRepoId(repo.id);
    // A late event for a PR reopened since must not cancel its new run: act on the PR as it is now.
    if (p) await withPrLock(p, event.number, () => retryRunSnapshot(() => readPrState(d, p, event.number)));
  }
  if (!ACTIONS.has(action) || !event || event.state !== "open") return;
  // Of the edits, only a new target branch matters: the PR may now go into a tested branch, or out of one.
  if (action === "edited" && !(payload.changes as { base?: unknown } | undefined)?.base) return;
  const project = d.db.projectByRepoId(repo.id);
  if (!project) return;
  const deps = { db: d.db, github: d.github, baseUrl: d.config.baseUrl };
  await withPrLock(project, event.number, () => retryRunSnapshot(async () => {
    const p = d.db.project(project.id);
    if (!p?.active || p.setup !== "ready" || !p.recipe) return;
    const fromRecipe = parseRecipe(p.recipe).trigger;
    const trigger: Trigger = { ...fromRecipe, branches: targetBranches(p, fromRecipe.branches) };
    const label = (payload.label as { name?: string } | undefined)?.name;
    if ((action === "labeled" || action === "unlabeled") && label !== trigger.label && label !== GATE_LABEL) return;
    let { pr } = await readPrState(d, p, event.number);
    checkTriggerSettings(d.db, p);
    // Found by the repository's id, fetched by its stored name: only the same repository counts.
    if (!sameRepository(p, pr)) throw new Error(`${p.repo}#${event.number} is in another repository than the event`);
    if (pr.state !== "open") return;
    checkRunSnapshot(d.db, p.id, pr);
    const hold = d.db.hold(p.id, pr.number);
    // A person clicking "Ready for review" on a PR the gate holds releases that head. A late click
    // for an older head releases nothing: the event's head must still be the PR's head.
    if (action === "ready_for_review" && hold?.held && gated(p, pr) && sender && !pr.draft && event.head.sha === pr.head.sha && await mayApprove(d, p, sender)) {
      await approve(deps, p, pr, sender.login);
      return;
    }
    const { retargeted, obsolete } = d.db.write(() => {
      checkRunSnapshot(d.db, p.id, pr);
      checkTriggerSettings(d.db, p);
      const latest = d.db.runsOfPr(p.id, pr.number, 1)[0];
      const previousTarget = hold?.target_branch ?? latest?.base_ref;
      const retargeted = previousTarget !== undefined && previousTarget !== pr.base.ref;
      const obsolete: Run[] = [];
      if ((retargeted && latest?.base_ref !== pr.base.ref) || (pr.draft && !hold?.held && latest?.automatic)) {
        obsolete.push(...d.db.supersedeRuns(p.id, pr.number, retargeted ? "the pull request changed target branch" : "the pull request became a draft"));
      }
      if (retargeted) {
        const old = d.db.runForHead(p.id, pr.number, pr.head.sha);
        d.db.invalidateTestsAgainstOtherBranches(p.id, pr.number, pr.base.ref);
        d.db.recordRetarget(p.id, pr.number, pr.base.ref);
        if (old?.status === "done" && old.base_ref !== pr.base.ref) obsolete.push(old);
      }
      return { retargeted, obsolete };
    });
    for (const run of obsolete) {
      await neutralizeObsoleteCheck(d, p, run, retargeted ? "the pull request changed target branch" : "the pull request became a draft").catch((err: Error) => logError("obsolete-check", err));
    }
    // Release a draft made by the gate before checking whether to queue a test.
    const releasing = hold?.held && !gated(p, pr);
    if (releasing) await applyGate(deps, p, pr);
    if (retargeted) {
      await refreshComment(deps, p, pr, { retargeted: true });
    } else if (releasing) {
      await refreshComment(deps, p, pr);
    }
    if (action === "unlabeled" && label === GATE_LABEL && !gated(p, pr)) return;
    // Drafts are not tested, except the ones the gate holds: those wait for exactly this test.
    if ((pr.draft && !hold?.held) || offTarget(p, pr)) return;
    // A hold GitHub refuses (e.g. the app lacks a permission) must not stop the test itself.
    const holdPr = () => applyGate(deps, p, pr).catch((err: Error) => logError("gate", err));
    let incompleteFiles = false;
    if (p.gate === 1 && gated(p, pr)) {
      // Held first, before anything else can take time; the label alone starts a run.
      await holdPr();
    } else {
      const match = await matchesAutomaticTrigger(d, p, pr, trigger);
      if (match === "no-match") {
        if (p.gate === 2 && hold?.held) await holdPr();
        return;
      }
      incompleteFiles = match === "incomplete";
    }
    // Changed files or the draft mutation can take time. Never supersede a run using the snapshot
    // from before those calls. A new push, retarget, or eligibility change has its own delivery.
    const current = await readRunSnapshot(d, p, pr.number);
    const usesLabel = (pull: PullRequest, name: string | undefined) => pull.labels.some((label) => label.name === name);
    if (!sameRepository(p, current) || current.state !== "open" || current.head.sha !== pr.head.sha || current.base.ref !== pr.base.ref || (current.draft !== pr.draft && !(current.draft && d.db.hold(p.id, pr.number)?.held && gated(p, current)))
      || usesLabel(current, trigger.label) !== usesLabel(pr, trigger.label) || usesLabel(current, GATE_LABEL) !== usesLabel(pr, GATE_LABEL)) return;
    pr = current;
    // A fork head gespann may not test on its own: its check says what it waits for. A label never
    // approves fork code, since it stays on the PR across pushes.
    const fork = forkGate(d.db, p, pr);
    if (fork.refused) {
      await waitForMaintainer(d, p, pr, fork, false);
      await holdPr();
      return;
    }
    const known = d.db.runForHead(p.id, pr.number, pr.head.sha);
    // A PR retargeted into another branch keeps its head, but its test against the old branch says nothing about the new one.
    if (p.gate === 2 && action === "ready_for_review" && sender?.type === "Bot" && known?.status === "failed" && known.base_ref === pr.base.ref) return;
    if (!known || known.status === "failed" || known.base_ref !== pr.base.ref) {
      const runId = await queueRun(d, p, pr, true, true, delivery);
      if (incompleteFiles) {
        const job = d.db.jobOfRun(runId);
        if (job) d.db.appendLog(job.id, "GitHub did not list all changed files. Testing because an unlisted file may match trigger.paths.");
      }
    }
    await holdPr();
  }));
}

/**
 * A fork head that waits gets a gespann check saying why and what starts it, once per head (or again
 * when `force`, e.g. after a `/gespann test` the host refuses). A newer push supersedes the older head's
 * test, as for any PR. Call inside withPrLock.
 */
async function waitForMaintainer(d: AppDeps, p: Project, pr: RunSnapshot, fork: ForkGate, force: boolean): Promise<void> {
  const hold = d.db.hold(p.id, pr.number);
  if (!force && hold?.wait_head === pr.head.sha && hold.wait_check) return;
  const { superseded, generation } = d.db.write(() => {
    checkRunSnapshot(d.db, p.id, pr);
    if (!force) checkTriggerSettings(d.db, p);
    d.db.advanceRunGeneration(p.id, pr.number);
    return { superseded: d.db.supersedeRuns(p.id, pr.number), generation: d.db.runGeneration(p.id, pr.number) };
  });
  await cancelChecks(d, superseded, true);
  const again = !!hold?.test_head && hold.test_head !== pr.head.sha;
  const gh = d.github();
  const existing = hold?.wait_head === pr.head.sha ? hold.wait_check : null;
  const check = existing ?? (await gh.createCheck(p.installation_id, p.repo, pr.head.sha, `${d.config.baseUrl}/projects/${p.id}`).catch((err: Error) => (logError("wait-check", err), null)));
  d.db.write(() => {
    if (d.db.runGeneration(p.id, pr.number) === generation) {
      d.db.setHold(p.id, pr.number, { wait_head: pr.head.sha, wait_check: check });
    }
  });
  // A head that waits for a maintainer is scanned first, so the maintainer sees what to read closely.
  const note = fork.waits === "maintainer" ? await scanFork(d, p, pr) : undefined;
  if (check) await gh.updateCheck(p.installation_id, p.repo, check, waitingCheck(fork, again, note)).catch((err: Error) => logError("wait-check", err));
  // A finding also reaches the PR's conversation, where a maintainer reads before commenting.
  if (note?.fresh && note.scan && note.scan.level !== "clean") {
    const body = `gespann scanned this fork PR before anyone tests it.\n\n${renderScan(note.scan, note.fileUrl, note.command)}`;
    await gh.comment(p.installation_id, p.repo, pr.number, body).catch((err: Error) => logError("scan-comment", err));
  }
}

/**
 * The scan of a fork head (scan.ts), once per head: a later call reads the stored one. `fresh` when this
 * call scanned. A scan GitHub does not answer for is no scan: the maintainer reads without it.
 * Call inside withPrLock.
 */
async function scanFork(d: AppDeps, p: Project, pr: PullRequest): Promise<ScanNote & { fresh: boolean }> {
  const repo = pr.head.repo?.full_name;
  const fileUrl = repo ? (file: string, line: number | null) => `https://github.com/${repo}/blob/${pr.head.sha}/${file.split("/").map((x) => encodeURIComponent(x).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)).join("/")}${line ? `#L${line}` : ""}` : undefined;
  const hold = d.db.hold(p.id, pr.number);
  const command = testCommand(pr);
  const comparison = JSON.stringify([pr.base.ref, pr.base.sha, pr.head.sha]);
  if (hold?.scan_head === comparison && hold.scan) return { scan: JSON.parse(hold.scan) as Scan, fileUrl, command, fresh: false };
  try {
    const scan = scanDiff(pr.head.sha, await d.github().compareFiles(p.installation_id, p.repo, pr.base.sha, pr.head.sha), pr.changed_files);
    d.db.setHold(p.id, pr.number, { scan_head: comparison, scan: JSON.stringify(scan) });
    return { scan, fileUrl, command, fresh: true };
  } catch (err) {
    logError("scan", err as Error);
    return { scan: null, error: (err as Error).message, fileUrl, command, fresh: false };
  }
}

const wrongHead = (sha: string, pr: PullRequest) => `Your comment names \`${sha.slice(0, 12)}\`, but the PR's head is now \`${pr.head.sha.slice(0, 12)}\`.`;
const commentSyntax = "Put the command on its own, with the full commit SHA.";

/** When the event happened by its own payload (the PR's or comment's last update); NaN when it names none. */
function eventTime(event: string | undefined, payload: Record<string, unknown>): number {
  const item = (event === "pull_request" ? payload.pull_request : payload.comment) as { updated_at?: unknown; created_at?: unknown } | undefined;
  const at = item?.updated_at ?? item?.created_at;
  return typeof at === "string" ? Date.parse(at) : NaN;
}

function issueCommentCommand(payload: Record<string, unknown>): RegExpExecArray | null {
  const comment = payload.comment as { body?: unknown } | undefined;
  const body = comment?.body;
  return typeof body === "string" ? /^\s*\/gespann\s+(approve|test|prove)\b/i.exec(body) : null;
}

async function onIssueComment(d: AppDeps, payload: Record<string, unknown>, delivery: string): Promise<void> {
  const issue = payload.issue as { number: number; pull_request?: unknown } | undefined;
  const comment = payload.comment as { body?: string; user?: { id: number } } | undefined;
  const sender = payload.sender as Sender | undefined;
  const repo = payload.repository as { id: number };
  if (payload.action !== "created" || !issue?.pull_request || !comment || !sender || sender.type !== "User" || comment.user?.id !== sender.id) return;
  const body = comment.body ?? "";
  const command = issueCommentCommand(payload);
  if (!command) return;
  const p = d.db.projectByRepoId(repo.id);
  if (!p) return;
  await withPrLock(p, issue.number, () => retryRunSnapshot(async () => {
    if (!await mayApprove(d, p, sender)) return;
    const pr = await readRunSnapshot(d, p, issue.number);
    // The project is found by the repository's id, the PR by its stored name: both must be the same repository.
    if (!sameRepository(p, pr)) return logError("comment", new Error(`${p.repo}#${issue.number} is in another repository than the comment`));
    const reply = async (text: string) => {
      await d.github().comment(p.installation_id, p.repo, pr.number, `@${sender.login} ${text}`).catch((err: Error) => logError("command-reply", err));
    };
    if (pr.state !== "open") {
      await reply("This pull request is closed. Use the command on an open pull request.");
      return;
    }
    if (command[1]?.toLowerCase() === "approve") {
      const sha = APPROVE.exec(body)?.[1]?.toLowerCase();
      if (sha !== pr.head.sha.toLowerCase()) {
        const reason = sha ? wrongHead(sha, pr) : commentSyntax;
        await reply(`gespann did not approve this PR. ${reason} Review the current head and comment:\n\n\`\`\`\n/gespann approve ${pr.head.sha}\n\`\`\``);
        return;
      }
      await approve({ db: d.db, github: d.github, baseUrl: d.config.baseUrl }, p, pr, sender.login);
      return;
    }
    if (command[1]?.toLowerCase() === "prove") {
      await proveOnRequest(d, p, pr, body, reply, delivery);
      return;
    }
    const access = /^\s*\/gespann\s+test\s+([0-9a-f]{40})\s+with access\s*$/i.exec(body);
    if (access && !isFork(pr)) {
      // The comment's signed sender, as a gespann user: only a project manager approves a commit's key access.
      const manager = d.db.userByGithubId(sender.id);
      if (!manager || !managesAccess(d.db, p, manager.id) || access[1]?.toLowerCase() !== pr.head.sha) {
        await d.github().comment(p.installation_id, p.repo, pr.number, "Access approval requires a project manager and the current full commit SHA.");
        return;
      }
      d.db.write(() => {
        checkRunSnapshot(d.db, p.id, pr);
        d.db.setHold(p.id, pr.number, { test_head: pr.head.sha, test_by: sender.login, access_owner: manager.id });
      });
      // What the manager granted, in the PR's own record (docs/access.md#who-approves-the-list).
      await d.github().comment(p.installation_id, p.repo, pr.number, `@${sender.login} approved commit ${pr.head.sha} with access. Runs of exactly this commit receive the stored keys its committed \`.gespann/verify.yml\` access list grants, and its code can use them and send them anywhere. A new push needs a new approval.`);
    }
    // "with access" is the approval above; the test request itself is the plain command.
    await testOnRequest(d, p, pr, sender.login, access ? body.replace(/[ \t]+with access\s*$/i, "") : body, reply, delivery);
  }));
}

/**
 * `/gespann test` by someone with access to the repository: tests the PR's head as it is now, whatever
 * the recipe's triggers say. On a fork PR that needs approval the comment has to name the head's full
 * commit SHA; it approves and tests exactly that commit. A bare `/gespann test`, or one naming an older
 * commit (a late or repeated delivery), approves nothing and gets the command to copy. A commit the scan
 * calls malicious needs the command with ` anyway` appended. Call inside withPrLock.
 */
async function testOnRequest(d: AppDeps, p: Project, pr: RunSnapshot, login: string, body: string, reply: (text: string) => Promise<void>, delivery: string): Promise<void> {
  if (p.setup !== "ready" || !p.recipe) {
    await reply("gespann did not start. Finish setting up this project before requesting a test.");
    return;
  }
  const test = TEST.exec(body);
  const sha = test?.[1]?.toLowerCase() ?? null;
  const wrongSha = sha !== pr.head.sha.toLowerCase();
  if (isFork(pr)) {
    const host = hostRefusal(d.db, p);
    if (host) {
      await waitForMaintainer(d, p, pr, { fork: true, refused: host, waits: "host" }, true);
      await reply(`gespann did not start: ${host}.`);
      return;
    }
    if (wrongSha) {
      if (!approvedToTest(d.db, p, pr)) await waitForMaintainer(d, p, pr, { fork: true, refused: maintainerNeeded(pr), waits: "maintainer" }, true);
      const reason = sha ? wrongHead(sha, pr) : commentSyntax;
      // The current head's scan (just made or read by waitForMaintainer) decides whether the command needs `anyway`.
      const malicious = (await scanFork(d, p, pr)).scan?.level === "malicious";
      const command = malicious ? `${testCommand(pr)} anyway` : testCommand(pr);
      const why = malicious ? "Its scan says it looks malicious (see the check), so read it first; the command needs `anyway`. " : "";
      await reply(`gespann did not start: a PR from a fork is approved per commit. ${reason} ${why}To test the current head, comment:\n\n\`\`\`\n${command}\n\`\`\``);
      return;
    }
    if (!approvedToTest(d.db, p, pr)) {
      // A commit the scan calls malicious needs `anyway`: the maintainer saw the findings.
      if (!test?.[2]) {
        const note = await scanFork(d, p, pr);
        if (note.scan?.level === "malicious") {
          await reply(`gespann did not start commit \`${pr.head.sha.slice(0, 12)}\`: its scan says it looks malicious.\n\n${renderScan(note.scan, note.fileUrl, note.command)}`);
          return;
        }
      }
      const current = await readRunSnapshot(d, p, pr.number);
      const project = d.db.project(p.id);
      if (!project?.recipe || project.setup !== "ready" || !sameRepository(project, current) || current.state !== "open" || current.head.sha !== pr.head.sha || current.base.ref !== pr.base.ref || current.base.sha !== pr.base.sha
        || !isFork(current) || current.head.repo?.full_name !== pr.head.repo?.full_name || hostRefusal(d.db, project)) {
        await reply("gespann did not start: the pull request changed. Review its current state and comment again to test it.");
        return;
      }
      d.db.write(() => {
        checkRunSnapshot(d.db, p.id, current);
        d.db.setHold(p.id, pr.number, { test_head: sha, test_by: login });
      });
      p = project;
      pr = current;
    }
  } else if (!test || (sha && wrongSha)) {
    const reason = sha ? wrongHead(sha, pr) : "Put the command on its own. You can include the full commit SHA or leave it out.";
    await reply(`gespann did not start. ${reason} To test the current head, comment:\n\n\`\`\`\n${testCommand(pr)}\n\`\`\``);
    return;
  }
  await queueRun(d, p, pr, false, true, delivery);
}

const PROVE = /^\s*\/gespann\s+prove\b/i;
const MAX_GOAL = 1000;

/**
 * `/gespann prove [goal]` by someone with access to the repository: like `/gespann test`, tests the PR's
 * head as it is now, and the tester checks the goal next to the diff and the PR text. gespann answers at
 * once with the run's link. A fork's head needs a maintainer's `/gespann test <commit>` first (the scan and
 * the per-commit approval), and one head is tested at most MAX_RUNS_PER_HEAD times. Call inside withPrLock.
 */
async function proveOnRequest(d: AppDeps, p: Project, pr: RunSnapshot, body: string, reply: (text: string) => Promise<void>, delivery: string): Promise<void> {
  if (p.setup !== "ready" || !p.recipe) {
    await reply("gespann did not start. Finish setting up this project before requesting a test.");
    return;
  }
  const goal = body.replace(PROVE, "").trim();
  const head = `\`${pr.head.sha.slice(0, 12)}\``;
  if (goal.length > MAX_GOAL) {
    await reply(`gespann did not start. Say what to prove in at most ${MAX_GOAL} characters.`);
    return;
  }
  if (isFork(pr) && !approvedToTest(d.db, p, pr)) {
    await reply(`gespann did not start: a PR from a fork is approved per commit. Read the change and comment \`${testCommand(pr)}\`. Once that test is done, repeat your \`/gespann prove\` comment.`);
    return;
  }
  const live = d.db.liveRunForHead(p.id, pr.number, pr.head.sha);
  const tested = d.db.runsAtHead(p.id, pr.number, pr.head.sha);
  if (!live && tested >= MAX_RUNS_PER_HEAD) {
    await reply(`gespann did not start: it already tested ${head} ${tested} times. Push a change, or use Rerun on the run page.`);
    return;
  }
  let started: { id: number; joined: boolean };
  try {
    started = await startRun(d, p, pr, false, true, delivery, undefined, goal || undefined);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    await reply(`gespann did not start: ${err.message}.`);
    return;
  }
  const url = `${d.config.baseUrl}/runs/${started.id}`;
  if (!started.joined) {
    await reply(`Testing ${head} now: ${url}${goal ? `\n\nGoal: ${goal.replace(/\s+/g, " ")}` : ""}`);
  } else if (live) {
    // One run per head at a time: a goal cannot join a run that started without it. Without `live`, it is a redelivery.
    const missed = goal && live.goal !== goal ? " That run does not check your goal: comment again once it is done." : "";
    await reply(`gespann is already testing ${head}: ${url}${missed}`);
  }
}

async function matchesAutomaticTrigger(d: AppDeps, p: Project, pr: PullRequest, trigger: Trigger): Promise<"match" | "no-match" | "incomplete"> {
  const decision = triggerByMetadata(trigger, { base: pr.base.ref, labels: pr.labels.map((l) => l.name) });
  if (decision) return decision.run ? "match" : "no-match";
  return d.github().matchChangedFiles(p.installation_id, p.repo, pr, (path) => matchesTriggerPath(trigger, path));
}

function isValidCheckIdentity(c: unknown): c is CheckIdentity {
  if (!c || typeof c !== "object") return false;
  const o = c as Record<string, unknown>;
  if ((o.source !== "status" && o.source !== "check") || typeof o.name !== "string" || !o.name) return false;
  if (o.producer !== null && typeof o.producer !== "string") return false;
  if (o.proof === undefined) return o.app === undefined && o.why === undefined;
  if (o.source !== "check" || !isValidPddCheckName(o.name) || typeof o.app !== "string" || !isValidPddCheckApp(o.app)) return false;
  return o.proof === "failed" ? o.why === undefined : o.proof === "inconclusive" && isProofStopWhy(o.why);
}

function failedCiChecks(run: Run): (string | CheckIdentity)[] {
  if (run.ci_failed !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(run.ci_failed);
    } catch {
      return [];
    }
    return Array.isArray(parsed) && parsed.every((c) => (typeof c === "string" ? c.length > 0 : isValidCheckIdentity(c))) ? parsed : [];
  }
  const legacy = /^the PR's other checks failed first \((.+)\); gespann tests once they pass$/.exec(run.error ?? "")?.[1];
  // The legacy summary joined names without escaping. A comma may be part of a name.
  if (!legacy || legacy.includes(", ") || / and \d+ more$/.test(legacy)) return [];
  return [legacy];
}

function recovered(checks: OtherChecks, failed: string | CheckIdentity): boolean {
  if (typeof failed === "string" && !checks.complete) return false;
  if (typeof failed !== "string" && failed.proof !== undefined) {
    if (checks.checkRuns === false || !failed.app) return false;
    const [m, ...more] = checks.observations.filter((obs) => obs.check.source === "check" && obs.check.name === failed.name && obs.app === failed.app);
    return !more.length && m?.status === "completed" && m.conclusion === "success";
  }
  const matches = checks.observations.filter(({ check }) => typeof failed === "string" ? check.name === failed
    : check.source === failed.source && check.name === failed.name && (failed.producer === null || check.producer === failed.producer));
  return matches.length === 1 && matches[0]?.result === "success";
}

const CI_RECOVERY_BATCH = 10;
const CI_RECOVERY_INTERVAL_MS = 60_000;

/** Revisit a bounded batch per tick. The cursor wraps so persistent red CI cannot starve newer skips. */
export async function recoverCiSkippedRuns(d: AppDeps, after: number): Promise<number> {
  const candidates = d.db.ciRecoveryCandidates(after, CI_RECOVERY_BATCH);
  for (const run of candidates) {
    const p = d.db.project(run.project_id);
    if (!p) continue;
    await withPrLock(p, run.pr, () => retryRunSnapshot(async () => {
      // CI first: it honours the installation's rate-limit cooldown, and red or running CI needs no PR read.
      const checks = await d.github().otherChecks(p.installation_id, p.repo, run.head, d.db, run.base_ref, d.db.ciRevision(p.repo_id, run.head));
      if (checks.pending.length || checks.failed.length) return;
      const failed = failedCiChecks(run);
      // A skip because CI could not be read has no failed check to wait for: a complete read of both sources, all green.
      const unread = !failed.length && unreadCiSkip(run);
      if (unread ? !completeRead(checks) : !failed.length || !failed.every((check) => recovered(checks, check))) return;
      const before = await readRunSnapshot(d, p, run.pr);
      if (!sameRepository(p, before) || before.state !== "open") return;
      const project = d.db.project(p.id);
      if (!project?.active || project.setup !== "ready" || !project.recipe) return;
      const fromRecipe = recipeTrigger(project.recipe);
      if (!fromRecipe) return;
      const trigger = { ...fromRecipe, branches: targetBranches(project, fromRecipe.branches) };
      if (!targetsBase(trigger.branches, before.base.ref) || before.head.sha !== run.head || before.base.ref !== run.base_ref) return;
      if ((project.gate === 2 || !gated(project, before)) && (await matchesAutomaticTrigger(d, project, before, trigger)) === "no-match") return;

      checkRunSnapshot(d.db, p.id, before);
      const pr = await readRunSnapshot(d, p, run.pr);
      const hasLabel = (pull: PullRequest, name: string | undefined) => pull.labels.some((label) => label.name === name);
      if (!sameRepository(project, pr) || pr.state !== "open" || pr.head.sha !== run.head || pr.base.ref !== run.base_ref
        || pr.base.sha !== before.base.sha || (pr.draft && !d.db.hold(p.id, pr.number)?.held)
        || hasLabel(pr, trigger.label) !== hasLabel(before, trigger.label) || hasLabel(pr, GATE_LABEL) !== hasLabel(before, GATE_LABEL)) return;
      const fork = forkGate(d.db, project, pr);
      if (fork.refused) return;
      const queued = d.db.claimCiRecovery(run.id, project, { project_id: p.id, pr: pr.number, title: pr.title.slice(0, 300), head: pr.head.sha, base: pr.base.sha, base_ref: pr.base.ref, token: randomBytes(16).toString("hex"), fork: fork.fork, automatic: true }, () => checkRunSnapshot(d.db, p.id, pr));
      if (queued) {
        void recordPush(d.db, d.github(), project.installation_id, pr, queued.id).catch(() => {});
        await publishRun(d, queued.id, true);
        if (project.gate === 2) await applyGate({ db: d.db, github: d.github, baseUrl: d.config.baseUrl }, project, pr);
      }
    })).catch((err: Error) => logError("CI recovery", err));
  }
  return candidates.length === CI_RECOVERY_BATCH ? candidates.at(-1)!.id : 0;
}

export function startCiRecovery(d: AppDeps): void {
  let after = 0;
  const tick = async () => {
    try {
      if (d.githubReady()) after = await recoverCiSkippedRuns(d, after);
    } catch (err) {
      logError("CI recovery", err as Error);
    } finally {
      setTimeout(() => void tick(), CI_RECOVERY_INTERVAL_MS).unref();
    }
  };
  setTimeout(() => void tick(), CI_RECOVERY_INTERVAL_MS).unref();
}

/** The team's choices of building blocks, from the project's `kits` column; anything unreadable counts as none. */
export function kitChoices(raw: string | null | undefined): Record<string, "use" | "own"> {
  try {
    const o = JSON.parse(raw || "{}") as Record<string, unknown>;
    return Object.fromEntries(Object.entries(o).filter(([k, v]) => isKit(k) && (v === "use" || v === "own"))) as Record<string, "use" | "own">;
  } catch {
    return {};
  }
}

/** The host a proxied service's key goes to, as the Setup page names it. */
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Names one saved recipe text, so an approval applies to the list the page showed and no later one. */
const recipeToken = (recipe: string) => createHash("sha256").update(recipe).digest("hex").slice(0, 32);

/**
 * The PR's other runs, as far as its run page needs them: the newest run when it is newer than this one (a
 * superseded run links to it), the runs of the same head with the base each was merged onto (the page says
 * when the same commit came to another result), and a fork's newest head that waits for a maintainer's
 * `/gespann test`. Reads only the columns it compares, since a live run's page asks on every poll.
 */
export function runHistory(db: Db, p: Project, run: Run) {
  type Brief = ReturnType<Db["runBriefsOfPr"]>[number];
  const brief = (r: Brief) => ({ id: r.id, head: r.head, base: r.base, status: r.status, outcome: r.outcome, conflict: !!r.conflict });
  const others = db.runBriefsOfPr(run.project_id, run.pr, 50).filter((r) => r.id !== run.id && r.branch === run.branch);
  const newest = others[0] && others[0].id > run.id ? brief(others[0]) : null;
  const hold = p.source ? undefined : db.hold(p.id, run.pr);
  const waits = hold?.wait_head && hold.wait_head !== hold.test_head && hold.wait_head !== run.head && !others.some((r) => r.head === hold.wait_head) ? hold.wait_head : null;
  return { newest, sameHead: others.filter((r) => r.head === run.head).map(brief), awaitingApproval: waits };
}
