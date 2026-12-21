import { createHmac, createSign, timingSafeEqual } from "node:crypto";
import type { ProofStopWhy } from "../verify/pdd.ts";
import type { GithubApp } from "./config.ts";
import type { Db } from "./db.ts";
import type { ImageLink } from "./references.ts";
import type { DiffFile } from "./scan.ts";

const API = "https://api.github.com";
const HEADERS = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "gespann" };

const GITHUB_REQUEST_MS = 20_000;

function githubRequestSignal(signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(GITHUB_REQUEST_MS);
  return signal ? AbortSignal.any([deadline, signal]) : deadline;
}

/** A user's GitHub token. `refresh` is null when the app's user tokens do not expire. */
export interface UserToken {
  access: string;
  refresh: string | null;
}

export class GithubError extends Error {
  readonly status: number;
  readonly headers?: Headers;
  readonly rateLimited: boolean;
  get throttled(): boolean {
    return this.status === 403 && (this.headers?.get("x-ratelimit-remaining") === "0" || this.headers?.has("retry-after") === true);
  }
  constructor(status: number, message: string, headers?: Headers, rateLimited = false) {
    super(`GitHub ${status}: ${message}`);
    this.status = status;
    this.headers = headers;
    this.rateLimited = rateLimited;
  }
}

class InvalidGithubResponse extends GithubError {}

export function githubUnavailable(err: unknown): boolean {
  return err instanceof GithubError ? !(err instanceof InvalidGithubResponse) && err.status >= 500 && err.status < 600 :
    (err instanceof TypeError && (err.message === "fetch failed" || (err.message === "terminated" && !!err.cause))) || (err instanceof Error && err.name === "TimeoutError");
}

async function request<T>(token: string, method: string, path: string, body?: unknown, fetchImpl: typeof fetch = fetch, signal?: AbortSignal, onResponse?: (headers: Headers) => void): Promise<T> {
  const res = await fetchImpl(path.startsWith("http") ? path : `${API}${path}`, {
    method,
    signal: githubRequestSignal(signal),
    headers: { ...HEADERS, Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) {
    const rateLimited = res.status === 403 && (res.headers.get("x-ratelimit-remaining") === "0"
      || res.headers.has("retry-after") || /secondary rate limit/i.test(text));
    throw new GithubError(res.status, `${method} ${path}: ${text.slice(0, 300)}`, res.headers, rateLimited);
  }
  onResponse?.(res.headers);
  return (text ? JSON.parse(text) : {}) as T;
}

export class GithubRateLimited extends Error {
  readonly retryAt: number;
  constructor(retryAt: number) {
    super("GitHub is rate limiting this installation");
    this.retryAt = retryAt;
  }
}

export function isRateLimit(err: GithubError): boolean {
  const { status, headers, message } = err;
  return status === 429 || (status === 403 && (headers?.has("retry-after") || headers?.get("x-ratelimit-remaining") === "0" || /rate limit|abuse detection/i.test(message)));
}

function resetTime(headers: Headers | undefined): number {
  const reset = Number(headers?.get("x-ratelimit-reset"));
  return headers?.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset) ? reset * 1000 : 0;
}

function retryTime(headers: Headers | undefined, now: number): number {
  const retry = headers?.get("retry-after")?.trim();
  if (!retry) return 0;
  if (/^\d+$/.test(retry)) return now + Number(retry) * 1000;
  return Date.parse(retry) || 0;
}

/** When GitHub says a rate-limited request may be sent again; 0 when it does not say. */
export const rateLimitUntil = (err: GithubError, now: number): number => Math.max(resetTime(err.headers), retryTime(err.headers, now));

const CI_CACHE_MS = 20_000;
const CI_CACHE_LIMIT = 1_000;
const CI_PAGE_SIZE = 100;
const CI_PAGE_LIMIT = 100;

export class GithubCiPageLimit extends Error {}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** RS256 JWT that authenticates as the app itself (10 minutes). */
export function appJwt(appId: string, privateKey: string, at = Math.floor(Date.now() / 1000)): string {
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat: at - 60, exp: at + 540, iss: appId }));
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(privateKey);
  return `${head}.${body}.${b64url(sig)}`;
}

/** GitHub signs webhook bodies with HMAC-SHA256 of the webhook secret. */
export function verifySignature(secret: string, body: string | Uint8Array, header: string | undefined): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const want = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const got = Buffer.from(header);
  return want.length === got.length && timingSafeEqual(want, got);
}

export interface PullRequest {
  number: number;
  /** GraphQL id, for draft changes. */
  node_id: string;
  /** Files the PR changes, as GitHub counts them. */
  changed_files?: number;
  title: string;
  body: string | null;
  draft: boolean;
  state: string;
  updated_at?: string;
  merged?: boolean;
  closed_at?: string | null;
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  base: { sha: string; ref: string; repo: { full_name: string; id?: number } };
  labels: { name: string }[];
  html_url: string;
  /** The PR author's relation to the base repository: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE, ... */
  author_association?: string;
}

export interface LinkedIssue {
  /** `#12`: always an issue of the PR's own repository. */
  ref: string;
  title: string;
  body: string;
  url: string;
  /** Images in the description that need the tracker to resolve (Jira attachments); never sent on to the tester. */
  images?: ImageLink[];
  /** Confluence pages the issue links (a Jira issue on Atlassian Cloud): often the spec it was written from. */
  pages?: LinkedPage[];
}

/** A Confluence page an issue links, as plain text. */
export interface LinkedPage {
  title: string;
  url: string;
  /** The page as plain text, or why gespann could not read it. */
  text: string;
}

const MAX_ISSUES = 5;

/** The name of gespann's own check; it never waits for itself. */
export const CHECK_NAME = "gespann/verify";

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  id?: number;
  app?: { id?: number; slug?: string } | null;
}

export interface CommitStatus {
  context: string;
  state: string;
  target_url?: string | null;
  creator?: { id?: number };
}

/** The PR head's other checks: the fast stages that must pass before an agent spends a sandbox on it. */
export interface CheckIdentity {
  source: "check" | "status";
  name: string;
  producer: string | null;
  /** For a configured `pdd.check` proof stop: trusted GitHub App slug. */
  app?: string;
  /** For a configured `pdd.check` proof stop: whether the proof check failed or was inconclusive. */
  proof?: "failed" | "inconclusive";
  /** For an inconclusive `pdd.check` proof stop: bounded reason why no proof result was available. */
  why?: ProofStopWhy;
}

export interface CheckObservation {
  check: CheckIdentity;
  result: "failed" | "success" | "other";
  /** For check runs: actual GitHub App slug (never equated with a numeric app ID). */
  app?: string | null;
  /** For check runs: raw GitHub check-run status (`queued`, `in_progress`, `completed`, ...). */
  status?: string;
  /** For check runs: raw GitHub check-run conclusion (`success`, `failure`, `cancelled`, ...). */
  conclusion?: string | null;
}

export interface OtherChecks {
  observations?: CheckObservation[];
  complete?: boolean;
  pending: string[];
  failed: string[];
  passed: string[];
  /** Checks that explicitly succeeded. Neutral and skipped still satisfy ordinary admission. */
  successful?: string[];
  /** False when the app may not read commit statuses (permission "Commit statuses: read"); only check runs count then. */
  statuses: boolean;
  /** False when GitHub refused access to check runs. */
  checkRuns?: false;
  ignored?: string[];
}

const FAILED = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale", "error"]);

export function otherChecks(runs: CheckRun[], statuses: CommitStatus[] | null, slug?: string, complete = statuses !== null): OtherChecks {
  const observations: CheckObservation[] = [];
  const out = { observations, complete, pending: [] as string[], failed: [] as string[], passed: [] as string[], successful: [] as string[], statuses: statuses !== null };
  for (const r of runs) {
    if (r.name === CHECK_NAME || (slug && r.app?.slug === slug)) continue;
    observations.push({
      check: { source: "check", name: r.name, producer: r.app?.id !== undefined ? String(r.app.id) : r.app?.slug ?? null },
      result: r.status !== "completed" ? "other" : r.conclusion === "success" ? "success" : FAILED.has(r.conclusion ?? "") ? "failed" : "other",
      app: r.app?.slug ?? null,
      status: r.status,
      conclusion: r.conclusion,
    });
    if (r.status !== "completed") out.pending.push(r.name);
    else if (FAILED.has(r.conclusion ?? "")) out.failed.push(r.name);
    else out.passed.push(r.name);
    if (r.status === "completed" && r.conclusion === "success") out.successful.push(r.name);
  }
  for (const s of statuses ?? []) {
    if (s.context === CHECK_NAME) continue;
    observations.push({ check: { source: "status", name: s.context, producer: s.creator?.id === undefined ? null : String(s.creator.id) },
      result: s.state === "success" ? "success" : FAILED.has(s.state) ? "failed" : "other" });
    if (s.state === "pending") out.pending.push(s.context);
    else if (FAILED.has(s.state)) out.failed.push(s.context);
    else out.passed.push(s.context);
    if (s.state === "success") out.successful.push(s.context);
  }
  return out;
}

interface RequiredStatus { context: string; integration_id?: number | null }

function withRequiredChecks(all: OtherChecks, required: RequiredStatus[], runs: CheckRun[], statuses: CommitStatus[] | null, slug: string): OtherChecks {
  const upstream = required.filter((r) => r.context !== CHECK_NAME);
  const green = upstream.length > 0 && upstream.every(({ context, integration_id }) => {
    const appId = integration_id && integration_id > 0 ? integration_id : null;
    const matching = runs.filter((r) => r.name === context && r.app?.slug !== slug && (!appId || r.app?.id === appId));
    // A commit status does not carry its GitHub App ID. Only infer a match when the ruleset allows any producer.
    const states = (statuses ?? []).filter((s) => s.context === context);
    return matching.length + (appId ? 0 : states.length) > 0
      && matching.every((r) => r.status === "completed" && ["success", "skipped", "neutral"].includes(r.conclusion ?? ""))
      && states.every((s) => s.state === "success");
  });
  if (!green) return all;
  const ignored = [...new Set([...all.failed, ...all.pending])];
  return ignored.length ? { ...all, failed: [], pending: [], ignored } : all;
}

/**
 * Issues the PR text closes with GitHub's keywords: `Fixes #12`, `closes owner/repo#3`,
 * `Resolves https://github.com/owner/repo/issues/4`. A bare mention (`#12`, `Refs #12`) is no goal of this PR.
 */
export function closingRefs(text: string, repo: string): { repo: string; number: number }[] {
  const out: { repo: string; number: number }[] = [];
  const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|([\w.-]+\/[\w.-]+))?#?(\d+)\b/gi;
  for (const m of text.matchAll(re)) {
    // A number only counts with `#` or as an issue URL: "fixes 3 bugs" is no reference.
    if (!m[1] && !m[0].includes("#")) continue;
    const r = { repo: m[1] ?? m[2] ?? repo, number: Number(m[3]) };
    if (!out.some((o) => o.repo.toLowerCase() === r.repo.toLowerCase() && o.number === r.number)) out.push(r);
  }
  return out;
}

export class Github {
  private readonly app: GithubApp;
  private readonly fetchImpl: typeof fetch;
  private readonly tokens = new Map<number, { token: string; expires: number }>();

  private readonly ciReads = new Map<string, Promise<OtherChecks>>();
  private readonly ciCache = new Map<string, { checks: OtherChecks; expires: number }>();

  constructor(app: GithubApp, fetchImpl: typeof fetch = fetch) {
    this.app = app;
    this.fetchImpl = fetchImpl;
  }

  get slug(): string {
    return this.app.slug;
  }

  installUrl(): string {
    return `https://github.com/apps/${this.app.slug}/installations/new`;
  }

  /** A server-side installation token, cached until shortly before it expires. */
  async installationToken(installationId: number, signal?: AbortSignal): Promise<string> {
    const cached = this.tokens.get(installationId);
    if (cached && cached.expires > Date.now() + 5 * 60_000) return cached.token;
    const r = await request<{ token: string; expires_at: string }>(appJwt(this.app.appId, this.app.privateKey), "POST", `/app/installations/${installationId}/access_tokens`, {}, this.fetchImpl, signal);
    this.tokens.set(installationId, { token: r.token, expires: Date.parse(r.expires_at) });
    return r.token;
  }

  /** Fresh Contents-read credential for just the repository being checked out. */
  async checkoutToken(installationId: number, repoId: number): Promise<string> {
    if (!Number.isSafeInteger(repoId) || repoId <= 0) throw new Error("Git checkout requires a GitHub repository ID");
    const r = await request<{ token?: string; repositories?: { id: number }[]; permissions?: Record<string, string> }>(
      appJwt(this.app.appId, this.app.privateKey), "POST", `/app/installations/${installationId}/access_tokens`,
      { repository_ids: [repoId], permissions: { contents: "read" } }, this.fetchImpl, AbortSignal.timeout(15_000),
    );
    if (!r.token || r.repositories?.length !== 1 || r.repositories[0]?.id !== repoId || r.permissions?.contents !== "read"
      || Object.entries(r.permissions).some(([name, level]) => !["contents", "metadata"].includes(name) || level !== "read")) {
      throw new Error("GitHub did not confirm repository-scoped read access");
    }
    return r.token;
  }

  /** GitHub revokes the installation token used to authenticate this request. */
  async revokeCheckoutToken(token: string): Promise<void> {
    await request(token, "DELETE", "/installation/token", undefined, this.fetchImpl, AbortSignal.timeout(5_000));
  }

  async asInstallation<T>(installationId: number, method: string, path: string, body?: unknown, signal?: AbortSignal, onResponse?: (headers: Headers) => void): Promise<T> {
    return request<T>(await this.installationToken(installationId, signal), method, path, body, this.fetchImpl, signal, onResponse);
  }

  authorizeUrl(redirectUri: string, state: string): string {
    const u = new URL("https://github.com/login/oauth/authorize");
    u.searchParams.set("client_id", this.app.clientId);
    u.searchParams.set("redirect_uri", redirectUri);
    u.searchParams.set("state", state);
    return u.toString();
  }

  async exchangeCode(code: string, redirectUri: string): Promise<UserToken> {
    return this.userToken({ code, redirect_uri: redirectUri });
  }

  /** A new user token for a refresh token. GitHub accepts each refresh token once. */
  async refreshUserToken(refresh: string, signal?: AbortSignal): Promise<UserToken> {
    return this.userToken({ grant_type: "refresh_token", refresh_token: refresh }, signal);
  }

  private async userToken(grant: Record<string, string>, signal?: AbortSignal): Promise<UserToken> {
    const res = await this.fetchImpl("https://github.com/login/oauth/access_token", {
      method: "POST",
      signal: githubRequestSignal(signal),
      headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "gespann" },
      body: JSON.stringify({ client_id: this.app.clientId, client_secret: this.app.clientSecret, ...grant }),
    });
    // GitHub answers a refused code or refresh token with 200 and `error`; other statuses are outages.
    const body: unknown = await res.json().catch((err: unknown) => {
      if (err instanceof SyntaxError) return null;
      throw err;
    });
    const r = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === "string" && v ? v : null);
    if (!res.ok) throw new GithubError(res.status, text(r.error_description) ?? "token endpoint failed");
    if (text(r.error)) throw new GithubError(400, text(r.error_description) ?? text(r.error) ?? "");
    // A malformed success confirms neither a token refusal nor a service outage.
    const access = text(r.access_token);
    if (!access || (r.refresh_token !== undefined && !text(r.refresh_token))) throw new InvalidGithubResponse(502, "no usable token in GitHub's answer");
    return { access, refresh: text(r.refresh_token) };
  }

  async user(userToken: string, signal?: AbortSignal): Promise<{ id: number; login: string; name: string | null; avatar_url: string; email?: string | null }> {
    return request(userToken, "GET", "/user", undefined, this.fetchImpl, signal);
  }

  /**
   * The user's verified primary address. It needs the app's "Email addresses" permission (read); an
   * app without it gets the public profile address, which GitHub also only allows when verified.
   */
  async verifiedEmail(userToken: string, publicEmail: string | null | undefined): Promise<string | null> {
    try {
      const list = await request<{ email: string; primary: boolean; verified: boolean }[]>(userToken, "GET", "/user/emails", undefined, this.fetchImpl);
      const primary = list.find((e) => e.primary && e.verified);
      if (primary) return primary.email;
    } catch {
      // No permission for the list: the public address below.
    }
    return publicEmail || null;
  }

  /** Installations of this app the user can access. */
  async userInstallations(userToken: string, signal?: AbortSignal): Promise<{ id: number; account: string }[]> {
    const r = await request<{ installations: { id: number; suspended_at?: string | null; account: { login: string } }[] }>(userToken, "GET", "/user/installations?per_page=100", undefined, this.fetchImpl, signal);
    return r.installations.filter((i) => !i.suspended_at).map((i) => ({ id: i.id, account: i.account.login }));
  }

  /** Repositories of one installation that this user can access (user token). */
  async userRepos(userToken: string, installationId: number, signal?: AbortSignal): Promise<{ id: number; full_name: string; default_branch: string; private: boolean; permissions?: { admin?: boolean; push?: boolean } }[]> {
    const out: { id: number; full_name: string; default_branch: string; private: boolean; permissions?: { admin?: boolean; push?: boolean } }[] = [];
    for (let page = 1; ; page++) {
      const r = await request<{ repositories: typeof out }>(userToken, "GET", `/user/installations/${installationId}/repositories?per_page=100&page=${page}`, undefined, this.fetchImpl, signal);
      out.push(...r.repositories);
      if (r.repositories.length < 100) break;
    }
    return out;
  }

  /** Effective base permission and immutable account ID, read with the installation token. */
  collaboratorPermission(installationId: number, repo: string, login: string, signal?: AbortSignal) {
    return this.asInstallation<{ permission: string; user: { id: number } | null }>(
      installationId, "GET", `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`, undefined, signal,
    );
  }

  async installationRepos(installationId: number): Promise<{ id: number; full_name: string; default_branch: string; private: boolean }[]> {
    const out: { id: number; full_name: string; default_branch: string; private: boolean }[] = [];
    for (let page = 1; page <= 10; page++) {
      const r = await this.asInstallation<{ repositories: typeof out }>(installationId, "GET", `/installation/repositories?per_page=100&page=${page}`);
      out.push(...r.repositories);
      if (r.repositories.length < 100) break;
    }
    return out;
  }

  /** Resolve the installation for the current name, then verify the stable repository id. */
  async projectRepository(fullName: string, repoId: number) {
    const path = fullName.split("/").map(encodeURIComponent).join("/");
    const signal = AbortSignal.timeout(2_000);
    const installation = await request<{ id: number; suspended_at: string | null }>(appJwt(this.app.appId, this.app.privateKey), "GET", `/repos/${path}/installation`, undefined, this.fetchImpl, signal);
    if (installation.suspended_at) return null;
    const repo = await this.asInstallation<{ id: number; full_name: string; default_branch: string; private: boolean }>(installation.id, "GET", `/repos/${path}`, undefined, signal);
    return repo.id === repoId ? { repo_id: repo.id, installation_id: installation.id, full_name: repo.full_name, default_branch: repo.default_branch, private: repo.private } : null;
  }

  /** Whether the repository is private right now, read by its id (stays right across renames). `signal` ends the token and the lookup together. */
  async repoPrivate(installationId: number, repoId: number, signal?: AbortSignal): Promise<boolean> {
    const r = await request<{ private?: unknown }>(await this.installationToken(installationId, signal), "GET", `/repositories/${repoId}`, undefined, this.fetchImpl, signal);
    if (typeof r.private !== "boolean") throw new Error(`GET /repositories/${repoId} answered no visibility`);
    return r.private;
  }

  /** The repository's branch names, at most 1000 (repositories with agent branches have many). */
  async branches(installationId: number, repo: string): Promise<string[]> {
    const out: string[] = [];
    for (let page = 1; page <= 10; page++) {
      const r = await this.asInstallation<{ name: string }[]>(installationId, "GET", `/repos/${repo}/branches?per_page=100&page=${page}`);
      out.push(...r.map((b) => b.name));
      if (r.length < 100) break;
    }
    return out;
  }

  async pull(installationId: number, repo: string, pr: number): Promise<PullRequest> {
    return this.asInstallation(installationId, "GET", `/repos/${repo}/pulls/${pr}`);
  }

  /**
   * The description of an issue or PR as GitHub renders it. Images uploaded to a private repository
   * carry a signed address there that works for a few minutes without a GitHub login.
   */
  async bodyHtml(installationId: number, repo: string, number: number): Promise<string> {
    const token = await this.installationToken(installationId);
    const res = await this.fetchImpl(`${API}/repos/${repo}/issues/${number}`, { signal: githubRequestSignal(), headers: { ...HEADERS, Accept: "application/vnd.github.full+json", Authorization: `Bearer ${token}` } });
    const text = await res.text();
    if (!res.ok) throw new GithubError(res.status, `GET /repos/${repo}/issues/${number}: ${text.slice(0, 300)}`);
    return String((JSON.parse(text) as { body_html?: unknown }).body_html ?? "");
  }

  /**
   * The issues of this repository that this PR says it resolves: GitHub's own list (closing keywords
   * and issues linked in the sidebar) plus closing keywords in the PR text that GitHub does not count,
   * e.g. on a PR into a branch other than the default. Issues of other repositories are left out: their
   * text would reach this repository's sandbox and PR comment, which may be public while they are not.
   * Throws when GitHub does not answer, so the run can say it judged without them.
   */
  async linkedIssues(installationId: number, repo: string, pr: number, body: string | null): Promise<LinkedIssue[]> {
    const [owner, name] = repo.split("/");
    const found = new Map<number, LinkedIssue>();
    const q = await this.asInstallation<{ errors?: { message: string }[]; data?: { repository?: { pullRequest?: { closingIssuesReferences?: { nodes: { number: number; title: string; body: string; url: string; repository: { nameWithOwner: string } }[] } } } } }>(
      installationId,
      "POST",
      "/graphql",
      {
        query: "query($owner: String!, $name: String!, $pr: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $pr) { closingIssuesReferences(first: 10) { nodes { number title body url repository { nameWithOwner } } } } } }",
        variables: { owner, name, pr },
      },
    );
    if (q.errors?.length) throw new GithubError(422, `closingIssuesReferences: ${q.errors.map((e) => e.message).join("; ").slice(0, 300)}`);
    for (const n of q.data?.repository?.pullRequest?.closingIssuesReferences?.nodes ?? []) {
      if (n.repository.nameWithOwner.toLowerCase() === repo.toLowerCase()) found.set(n.number, { ref: `#${n.number}`, title: n.title, body: n.body ?? "", url: n.url });
    }
    for (const r of closingRefs(body ?? "", repo)) {
      if (found.size >= MAX_ISSUES) break;
      if (r.repo.toLowerCase() !== repo.toLowerCase() || found.has(r.number)) continue;
      // A number that is no issue (a typo, a PR) is no goal; any other GitHub failure stops the lookup.
      const i = await this.asInstallation<{ number: number; title: string; body: string | null; html_url: string; pull_request?: unknown }>(installationId, "GET", `/repos/${repo}/issues/${r.number}`).catch((err: unknown) => {
        if (err instanceof GithubError && (err.status === 404 || err.status === 410)) return null;
        throw err;
      });
      if (i && !i.pull_request) found.set(r.number, { ref: `#${r.number}`, title: i.title, body: i.body ?? "", url: i.html_url });
    }
    return [...found.values()].slice(0, MAX_ISSUES);
  }

  /** GitHub lists at most 3,000 files. A matching old or new name is enough to stop paging. */
  async matchChangedFiles(installationId: number, repo: string, pr: Pick<PullRequest, "number" | "changed_files">, matches: (path: string) => boolean): Promise<"match" | "no-match" | "incomplete"> {
    const pageSize = 100;
    const maxFiles = 3_000;
    if (pr.changed_files !== undefined && pr.changed_files > maxFiles) return "incomplete";
    let seen = 0;
    for (let page = 1; page <= maxFiles / pageSize; page++) {
      const files = await this.asInstallation<{ filename: string; previous_filename?: string }[]>(installationId, "GET", `/repos/${repo}/pulls/${pr.number}/files?per_page=${pageSize}&page=${page}`).catch(() => null);
      // A failed page, including a GitHub request timeout, leaves the path decision incomplete.
      if (!Array.isArray(files)) return "incomplete";
      if (files.some((f) => matches(f.filename) || (f.previous_filename !== undefined && matches(f.previous_filename)))) return "match";
      seen += files.length;
      if (files.length < pageSize) break;
    }
    if (pr.changed_files !== undefined && seen !== pr.changed_files) return "incomplete";
    return pr.changed_files === undefined && seen >= maxFiles ? "incomplete" : "no-match";
  }

  /**
   * The files of `base...head` with their diffs, for the scan of a fork head (scan.ts). Both are commits,
   * so a push while gespann reads cannot swap the content under the head it scans. GitHub returns at most
   * 300 files here; `patch` is missing for binary files and very large diffs.
   */
  async compareFiles(installationId: number, repo: string, base: string, head: string): Promise<DiffFile[]> {
    const r = await this.asInstallation<{ files?: DiffFile[] }>(installationId, "GET", `/repos/${repo}/compare/${base}...${head}?per_page=1`);
    return (r.files ?? []).map((f) => ({ filename: f.filename, status: f.status, ...(f.patch === undefined ? {} : { patch: f.patch }) }));
  }

  /** Repeated jobs for the same commit share CI reads; a failed read never enters the cache. */
  async otherChecks(installationId: number, repo: string, sha: string, db: Db, baseRef?: string, revision?: number): Promise<OtherChecks> {
    const key = JSON.stringify([installationId, repo.toLowerCase(), sha, baseRef, revision]);
    const cached = this.ciCache.get(key);
    if (revision === undefined && cached && cached.expires > Date.now()) return cached.checks;
    const active = this.ciReads.get(key);
    if (active) return active;

    const read = this.readOtherChecks(installationId, repo, sha, db, baseRef).then((checks) => {
      if (revision === undefined) {
        this.ciCache.delete(key);
        this.ciCache.set(key, { checks, expires: Date.now() + CI_CACHE_MS });
        if (this.ciCache.size > CI_CACHE_LIMIT) this.ciCache.delete(this.ciCache.keys().next().value!);
      }
      return checks;
    }).finally(() => this.ciReads.delete(key));
    this.ciReads.set(key, read);
    return read;
  }

  private assertCiAvailable(installationId: number, db: Db): void {
    const until = db.ciRetryAt(installationId);
    if (until > Date.now()) throw new GithubRateLimited(until);
  }

  /**
   * Read CI results in GitHub's order, retaining read pages for history when a later one fails.
   * Permission denial on page one means an unavailable source. A later denial is an incomplete read.
   */
  private async readCiPages<T>(
    installationId: number, token: string, path: string, out: T[], signal: AbortSignal, db: Db, key?: "check_runs" | "statuses",
  ): Promise<boolean> {
    const url = new URL(path, API);
    url.searchParams.set("per_page", String(CI_PAGE_SIZE));
    let total = 0;
    for (let page = 1; page <= CI_PAGE_LIMIT; page++) {
      signal.throwIfAborted();
      this.assertCiAvailable(installationId, db);
      url.searchParams.set("page", String(page));
      let hasNext = false;
      const result = await request<T[] | { check_runs?: T[]; statuses?: T[]; total_count?: number }>(
        token, "GET", url.href, undefined, this.fetchImpl, signal, (headers) => {
          hasNext = /;\s*rel="next"/.test(headers.get("link") ?? "");
          const until = resetTime(headers);
          const now = Date.now();
          if (until > now) db.deferCiReads(installationId, now, until, false);
        },
      ).catch((err: unknown) => {
        if (!(err instanceof GithubError)) throw err;
        if (isRateLimit(err)) {
          const now = Date.now();
          const advertised = Math.max(resetTime(err.headers), retryTime(err.headers, now));
          throw new GithubRateLimited(db.deferCiReads(installationId, now, advertised, true));
        }
        if (page === 1 && (err.status === 403 || err.status === 404)) return null;
        throw err;
      });
      if (result === null) return false;
      const items = Array.isArray(result) ? (key ? undefined : result) : key && result[key];
      if (!Array.isArray(items)) break;
      const count = Array.isArray(result) ? undefined : result.total_count;
      out.push(...items);
      total = Math.max(total, count ?? 0);
      if (!hasNext && out.length >= total && (count !== undefined || items.length < CI_PAGE_SIZE)) return true;
      if (items.length === 0) break;
      if (page === CI_PAGE_LIMIT) {
        throw new GithubCiPageLimit(`GitHub's CI results exceed the ${CI_PAGE_LIMIT}-page limit for ${key ?? "status history"} (read ${out.length}${total ? ` of ${total}` : ""})`);
      }
    }
    throw new Error(`GitHub did not list all CI results for ${key ?? "status history"} (read ${out.length}${total ? ` of ${total}` : ""}).`);
  }

  private async readOtherChecks(installationId: number, repo: string, sha: string, db: Db, baseRef?: string): Promise<OtherChecks> {
    this.assertCiAvailable(installationId, db);
    try {
      const signal = AbortSignal.timeout(GITHUB_REQUEST_MS);
      const token = await this.installationToken(installationId, signal);
      const path = `/repos/${repo}/commits/${sha}`;
      const runs: CheckRun[] = [];
      const statuses: CommitStatus[] = [];
      const runsAvailable = await this.readCiPages(installationId, token, path + "/check-runs?filter=latest", runs, signal, db, "check_runs");
      const statusesAvailable = await this.readCiPages(installationId, token, path + "/status", statuses, signal, db, "statuses");
      const until = db.ciRetryAt(installationId);
      if (until && until <= Date.now()) db.clearExpiredCiBackoff(installationId, Date.now());
      const checks = otherChecks(runs, statusesAvailable ? statuses : null, this.app.slug, runsAvailable && statusesAvailable);
      if (!runsAvailable) return { ...checks, checkRuns: false };
      if (!baseRef || !statusesAvailable || !checks.passed.length || !(checks.pending.length || checks.failed.length)) return checks;
      const required = await this.requiredChecks(installationId, repo, baseRef, db).catch(() => null);
      return required ? withRequiredChecks(checks, required, runs, statuses, this.app.slug) : checks;
    } catch (err) {
      if (!(err instanceof GithubError) || !isRateLimit(err)) throw err;
      const now = Date.now();
      const advertised = Math.max(resetTime(err.headers), retryTime(err.headers, now));
      throw new GithubRateLimited(db.deferCiReads(installationId, now, advertised, true));
    }
  }

  /** Both protection systems can require checks on the same branch. */
  private async requiredChecks(installationId: number, repo: string, baseRef: string, db: Db): Promise<RequiredStatus[] | null> {
    this.assertCiAvailable(installationId, db);
    const ref = encodeURIComponent(baseRef);
    const signal = AbortSignal.timeout(2500);
    // The branch response includes classic status contexts without needing Administration access.
    const branch = await this.asInstallation<{
      protected: boolean;
      protection?: { required_status_checks?: {
        contexts: string[];
        checks?: { context: string; app_id?: number | null }[];
      } };
    }>(installationId, "GET", `/repos/${repo}/branches/${ref}`, undefined, signal);
    const required: RequiredStatus[] = [];
    if (branch.protected !== false) {
      const classic = branch.protection?.required_status_checks;
      if (!Array.isArray(classic?.contexts)) return null;
      for (const check of classic.checks ?? []) {
        required.push({ context: check.context, integration_id: check.app_id ?? null });
      }
      for (const context of classic.contexts) {
        if (!required.some((check) => check.context === context)) required.push({ context });
      }
    }

    for (let page = 1; page <= 5; page++) {
      this.assertCiAvailable(installationId, db);
      const rules = await this.asInstallation<{ type: string; parameters?: { required_status_checks?: RequiredStatus[] } }[]>(
        installationId, "GET", `/repos/${repo}/rules/branches/${ref}?per_page=100&page=${page}`, undefined, signal,
      );
      if (!Array.isArray(rules)) return null;
      for (const rule of rules) {
        if (rule.type === "workflows") return null; // These rules do not identify their required status contexts.
        if (rule.type !== "required_status_checks") continue;
        const checks = rule.parameters?.required_status_checks;
        if (!Array.isArray(checks)) return null;
        required.push(...checks);
      }
      if (rules.length < 100) return required;
    }
    return null; // Keep the existing gate if the rules exceed the page limit.
  }

  /** Earlier CI failures retained by GitHub for this head, before the newest result per context. */
  async earlierCiFailures(installationId: number, repo: string, sha: string, db: Db): Promise<string[]> {
    const path = `/repos/${repo}/commits/${sha}`;
    const signal = AbortSignal.timeout(2500);
    const checks: CheckRun[] = [];
    const statuses: CommitStatus[] = [];
    this.assertCiAvailable(installationId, db);
    const token = await this.installationToken(installationId, signal);
    const completed = await Promise.all([
      this.readCiPages(installationId, token, path + "/check-runs?filter=all", checks, signal, db, "check_runs").catch(() => false),
      this.readCiPages(installationId, token, path + "/statuses", statuses, signal, db).catch(() => false),
    ]);
    const results = new Map<string, { name: string; states: string[] }>();
    const add = (key: string, name: string, state: string) => {
      const entry = results.get(key);
      if (entry) entry.states.push(state);
      else results.set(key, { name, states: [state] });
    };
    for (const r of checks.sort((a, b) => (b.id ?? 0) - (a.id ?? 0))) {
      if (r.name === CHECK_NAME || r.app?.slug === this.app.slug) continue;
      const state = r.status === "completed" ? r.conclusion : "pending";
      if (state) add(`check:${r.app?.slug}:${r.name}`, r.name, state);
    }
    const seen = new Set<string>();
    for (const status of statuses) {
      if (status.context === CHECK_NAME) continue;
      const key = `status:${status.context}`;
      // An older pending update is not a separate result. Keep it when it is the latest state.
      if (status.state === "pending" && results.has(key)) continue;
      // Buildkite publishes several status updates with the same build URL for a single attempt.
      const attempt = `${key}:${status.target_url}:${FAILED.has(status.state) ? "failed" : status.state}`;
      if (status.target_url && seen.has(attempt)) continue;
      seen.add(attempt);
      add(key, status.context, status.state);
    }
    const history = [...results.values()].flatMap(({ name, states }) => {
      const earlier = states.slice(1).filter((state) => FAILED.has(state)).length;
      if (!earlier) return [];
      const displayName = name.replaceAll(/[\r\n`]/g, " ").slice(0, 150);
      return [`- \`${displayName}\`: oldest visible result ${states.at(-1)}, latest result ${states[0]}, earlier failures ${earlier}`];
    }).slice(0, 10);
    if (!completed.every(Boolean)) history.unshift("CI history is incomplete. GitHub did not return all earlier results.");
    return history;
  }

  /** An accepted check POST can lose its response. Match our stable run identity before retrying. */
  async findCheck(installationId: number, repo: string, headSha: string, detailsUrl: string, externalId?: string): Promise<number | null> {
    for (let page = 1; page <= 10; page++) {
      type Existing = { id: number; details_url: string; external_id?: string; app: { slug: string } | null };
      const { check_runs } = await this.asInstallation<{ check_runs: Existing[] }>(installationId, "GET", `/repos/${repo}/commits/${headSha}/check-runs?check_name=${encodeURIComponent(CHECK_NAME)}&filter=all&per_page=100&page=${page}`);
      const match = check_runs.find((check) => check.app?.slug === this.app.slug && ((externalId && check.external_id === externalId) || check.details_url === detailsUrl));
      if (match) return match.id;
      if (check_runs.length < 100) break;
    }
    return null;
  }

  async createCheck(installationId: number, repo: string, headSha: string, detailsUrl: string, retry = false, externalId?: string): Promise<number> {
    if (retry) {
      const existing = await this.findCheck(installationId, repo, headSha, detailsUrl, externalId);
      if (existing) return existing;
    }
    const r = await this.asInstallation<{ id: number }>(installationId, "POST", `/repos/${repo}/check-runs`, {
      name: CHECK_NAME,
      head_sha: headSha,
      status: "queued",
      details_url: detailsUrl,
      ...(externalId ? { external_id: externalId } : {}),
    });
    return r.id;
  }

  async updateCheck(
    installationId: number,
    repo: string,
    checkId: number,
    fields: { status?: "queued" | "in_progress" | "completed"; conclusion?: "success" | "failure" | "neutral" | "cancelled" | "skipped"; title?: string; summary?: string; text?: string; detailsUrl?: string },
  ): Promise<void> {
    const body: Record<string, unknown> = {};
    if (fields.status) body.status = fields.status;
    if (fields.detailsUrl) body.details_url = fields.detailsUrl;
    if (fields.conclusion) {
      body.conclusion = fields.conclusion;
      body.completed_at = new Date().toISOString();
    }
    if (fields.title) body.output = { title: fields.title, summary: fields.summary ?? "", ...(fields.text ? { text: fields.text } : {}) };
    await this.asInstallation(installationId, "PATCH", `/repos/${repo}/check-runs/${checkId}`, body);
  }

  async comment(installationId: number, repo: string, pr: number, body: string, recover = false): Promise<number> {
    if (recover) {
      // GitHub lists issue comments oldest first. Read the latest pages first.
      type Comment = { id: number; body: string; user: { login: string } | null };
      const signal = AbortSignal.timeout(20_000);
      const pagePath = (page: number) => `/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`;
      const find = (comments: Comment[]) => comments.findLast((c) => c.user?.login === `${this.app.slug}[bot]` && c.body === body);
      let last = 1;
      const first = await this.asInstallation<Comment[]>(installationId, "GET", pagePath(1), undefined, signal, (headers) => {
        const link = headers.get("link")?.match(/<([^>]+)>;\s*rel="last"/)?.[1];
        const page = link ? Number(new URL(link).searchParams.get("page")) : 1;
        if (Number.isSafeInteger(page) && page > 1) last = page;
      });
      for (let page = last; page > Math.max(0, last - 5); page--) {
        const comments = page === 1 ? first : await this.asInstallation<Comment[]>(installationId, "GET", pagePath(page), undefined, signal);
        const found = find(comments);
        if (found) return found.id;
      }
    }
    return (await this.asInstallation<{ id: number }>(installationId, "POST", `/repos/${repo}/issues/${pr}/comments`, { body })).id;
  }

  async updateComment(installationId: number, repo: string, commentId: number, body: string): Promise<void> {
    await this.asInstallation(installationId, "PATCH", `/repos/${repo}/issues/comments/${commentId}`, { body });
  }

  /** Turns a PR into a draft (which GitHub never merges) or back into ready for review. */
  async setDraft(installationId: number, nodeId: string, draft: boolean): Promise<void> {
    const mutation = draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
    const r = await this.asInstallation<{ errors?: { message: string }[] }>(installationId, "POST", "/graphql", {
      query: `mutation($id: ID!) { ${mutation}(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`,
      variables: { id: nodeId },
    });
    if (r.errors?.length) throw new GithubError(422, `${mutation}: ${r.errors.map((e) => e.message).join("; ").slice(0, 300)}`);
  }
}

/** Manifest for the one-click GitHub App creation (https://docs.github.com/apps/sharing-github-apps/registering-a-github-app-from-a-manifest). */
export function appManifest(baseUrl: string, name: string): Record<string, unknown> {
  return {
    name,
    url: baseUrl,
    hook_attributes: { url: `${baseUrl}/github/webhook`, active: true },
    redirect_url: `${baseUrl}/setup/github/created`,
    callback_urls: [`${baseUrl}/auth/github/callback`],
    setup_url: `${baseUrl}/auth/github`,
    setup_on_update: true,
    public: true,
    // contents: write only because GitHub requires it to switch a PR to draft and back (the merge
    // gate); the token handed into sandboxes is narrowed to contents: read.
    // emails: read, for the address gespann mails when a project's tests keep failing.
    default_permissions: { checks: "write", contents: "write", metadata: "read", pull_requests: "write", issues: "write", statuses: "read", emails: "read", members: "read" },
    // issue_comment: "/gespann approve" releases a PR the merge gate holds.
    default_events: ["pull_request", "issue_comment", "repository", "check_run", "status", "member", "membership", "organization"],
  };
}

export async function convertManifest(code: string, fetchImpl: typeof fetch = fetch): Promise<{ id: number; slug: string; pem: string; webhook_secret: string; client_id: string; client_secret: string }> {
  const res = await fetchImpl(`${API}/app-manifests/${encodeURIComponent(code)}/conversions`, { method: "POST", headers: HEADERS, signal: githubRequestSignal() });
  if (!res.ok) throw new GithubError(res.status, (await res.text()).slice(0, 300));
  return (await res.json()) as { id: number; slug: string; pem: string; webhook_secret: string; client_id: string; client_secret: string };
}
