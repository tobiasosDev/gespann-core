import { isIP } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { supportEmail } from "./extension.ts";
import { mailSettings } from "./mail.ts";
import { localSessionSecret } from "./session-secret.ts";

export interface Config {
  baseUrl: string;
  bindHost: string;
  port: number;
  dataDir: string;
  dbPath: string;
  sessionSecret: string;
  previousSessionSecret?: string;
  browserSessionRevocationId?: string;
  internalTokens?: { control: string; checkout: string; allowLegacy: boolean };
  /** Startup allows a generated secret only for a loopback development instance. */
  usesGeneratedSessionSecret: boolean;
  /** `SUPPORT_EMAIL`: where users write for help, shown in the sidebar and on error pages; null shows nothing. */
  supportEmail?: string | null;
  /** `SERVER_MODULE`: path of a module that adds pages and a say over jobs; "" for none. */
  serverModule: string;
  /** Days after a PR closes unmerged until its runs' screenshots and recordings are deleted; null keeps them. */
  mediaRetentionDays: number | null;
  /** The same for a merged PR, longer so release notes over a quarter still find its media; null keeps them. */
  mediaRetentionMergedDays: number | null;
  /** Guards /setup (GitHub App creation). */
  adminToken: string;
  /** `ALLOWED_USERS`: GitHub logins (lowercase) that may sign in; empty lets every GitHub user in. */
  allowedUsers: string[];
  production: boolean;
  /** `JIRA_ALLOW_PRIVATE=1`: Jira may sit in a private network and answer over http (a self-hosted instance inside that network). */
  jiraAllowPrivate: boolean;
  /** `WEBHOOK_ALLOW_PRIVATE=1`: project webhooks may go to a private network, also over http (a self-hosted instance inside that network). */
  webhookAllowPrivate?: boolean;
  /** `PARALLEL_CI=1`: start runs in parallel with pending CI checks (still skips immediately if another check already failed). */
  parallelCi: boolean;
  /** `BRANCH_CHECK_REPOS`: repositories (`owner/repo`, lowercase) whose agents may ask for a quick check of a branch (docs/branch-check.md); empty turns it off. */
  branchCheckRepos: string[];
  /** `SMTP_URL` and `MAIL_FROM`; an empty `smtpUrl` sends no mail (mail.ts). */
  mail: { smtpUrl: string; from: string };
  /**
   * `LITE=1`: gespann lite (docs/lite.md). One local user without sign-in, projects are git repositories
   * on this machine, no GitHub App. Only for an instance bound to 127.0.0.1.
   */
  lite: boolean;
  /** `LITE_ROOT`: lite tests only repositories under this directory (the launcher mounts it read-only). */
  liteRoot: string;
  /** `CODEX_BASE_URL` is set: Codex runs against that Responses API endpoint, no ChatGPT sign-in needed. */
  codexEndpoint: boolean;
  /** Overrides for the GitHub App; otherwise they come from the settings table (manifest flow). */
  github: Partial<GithubApp>;
  /**
   * `SIGN_IN_STARTS_PER_HOUR` and `SIGN_IN_STARTS_PER_DAY`: how many agent sign-ins (each a short-lived sandbox) one
   * user may start, across agents; 0 turns a window off.
   */
  signInLimits: SignInLimits;
}

export interface SignInLimits {
  hour: number;
  day: number;
}

/** Sign-ins one user may start across agents: 5 an hour, 20 in 24 hours. */
export const SIGN_IN_LIMITS: SignInLimits = { hour: 5, day: 20 };

export interface GithubApp {
  appId: string;
  slug: string;
  privateKey: string;
  webhookSecret: string;
  clientId: string;
  clientSecret: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === "production";
  const lite = env.LITE === "1";
  const dataDir = env.DATA_DIR ?? (production ? "/data" : join(process.cwd(), ".data"));
  const port = Number(env.PORT ?? 3000);
  const baseUrl = (env.BASE_URL ?? `http://localhost:${port}`).replace(/\/$/, "");
  const uiUrl = env.UI_URL ?? baseUrl;
  const bindHost = env.BIND_HOST ?? (production ? "0.0.0.0" : "127.0.0.1");
  const explicitSecret = env.SESSION_SECRET ?? "";
  const secretLength = Array.from(explicitSecret.trim()).length;
  const publicInstance = !isLoopbackIp(bindHost) || !isLoopbackUrl(baseUrl) || !isLoopbackUrl(uiUrl);
  if (explicitSecret.trim() === "dev-only-session-secret" || ((production || publicInstance) && secretLength < 32)) {
    throw new Error("Set SESSION_SECRET to a unique secret of at least 32 characters before serving outside loopback or in production.");
  }
  if (production && !lite && !baseUrl.startsWith("https://")) {
    throw new Error("Set BASE_URL to the public HTTPS URL (https BASE_URL is required in production).");
  }
  const liteRoot = (env.LITE_ROOT ?? "/").trim() || "/";
  if (lite && !isAbsolute(liteRoot)) throw new Error(`LITE_ROOT ${liteRoot} is not an absolute path`);
  const github: Partial<GithubApp> = {};
  if (env.GITHUB_APP_ID) github.appId = env.GITHUB_APP_ID;
  if (env.GITHUB_APP_SLUG) github.slug = env.GITHUB_APP_SLUG;
  if (env.GITHUB_APP_PRIVATE_KEY) github.privateKey = env.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n");
  if (env.GITHUB_WEBHOOK_SECRET) github.webhookSecret = env.GITHUB_WEBHOOK_SECRET;
  if (env.GITHUB_CLIENT_ID) github.clientId = env.GITHUB_CLIENT_ID;
  if (env.GITHUB_CLIENT_SECRET) github.clientSecret = env.GITHUB_CLIENT_SECRET;
  const allowedUsers = (env.ALLOWED_USERS ?? "").split(",").map((l) => l.trim().toLowerCase()).filter(Boolean);
  if (env.ALLOWED_USERS !== undefined && !allowedUsers.length) throw new Error("ALLOWED_USERS is set but names no GitHub login; remove it to let everyone sign in");
  const dbPath = env.DATABASE_PATH ?? join(dataDir, "gespann.sqlite");
  const mediaRetentionDays = days(env, "MEDIA_RETENTION_DAYS", "10");
  const mediaRetentionMergedDays = days(env, "MEDIA_RETENTION_MERGED_DAYS", "90");
  const control = env.GESPANN_CONTROL_TOKEN?.trim() ?? "";
  const checkout = env.GESPANN_CHECKOUT_TOKEN?.trim() ?? "";
  const retirement = env.GESPANN_ALLOW_LEGACY_INTERNAL_TOKEN?.trim();
  if (retirement !== undefined && !["0", "1"].includes(retirement)) throw new Error("GESPANN_ALLOW_LEGACY_INTERNAL_TOKEN must be 0 or 1.");
  if (retirement === "0" && (!control || !checkout)) throw new Error("Keep both scoped credentials configured when legacy access is disabled.");
  if ((control || checkout) && (control.length < 32 || checkout.length < 32 || control === checkout)) {
    throw new Error("Set GESPANN_CONTROL_TOKEN and GESPANN_CHECKOUT_TOKEN to distinct random values of at least 32 characters.");
  }
  const usesGeneratedSessionSecret = secretLength === 0;
  return {
    baseUrl,
    bindHost,
    port,
    dataDir,
    dbPath,
    sessionSecret: usesGeneratedSessionSecret ? localSessionSecret(dbPath) : explicitSecret,
    previousSessionSecret: env.SESSION_SECRET_PREVIOUS || undefined,
    browserSessionRevocationId: env.BROWSER_SESSION_REVOCATION_ID?.trim() || undefined,
    usesGeneratedSessionSecret,
    internalTokens: control ? { control, checkout, allowLegacy: retirement !== "0" } : undefined,
    supportEmail: support(env.SUPPORT_EMAIL),
    serverModule: (env.SERVER_MODULE ?? "").trim(),
    mediaRetentionDays,
    mediaRetentionMergedDays,
    adminToken: env.ADMIN_TOKEN ?? "",
    allowedUsers,
    production,
    jiraAllowPrivate: /^(1|true|yes)$/i.test((env.JIRA_ALLOW_PRIVATE ?? "").trim()),
    webhookAllowPrivate: /^(1|true|yes)$/i.test((env.WEBHOOK_ALLOW_PRIVATE ?? "").trim()),
    parallelCi: /^(1|true|yes)$/i.test((env.PARALLEL_CI ?? "").trim()),
    branchCheckRepos: branchCheckRepos(env.BRANCH_CHECK_REPOS),
    mail: mailSettings(env),
    lite,
    liteRoot: resolve(liteRoot),
    // Lite only, as in the orchestrator: a hosted instance keeps every run on its owner's sign-in.
    codexEndpoint: lite && !!env.CODEX_BASE_URL?.trim(),
    github,
    signInLimits: { hour: count(env, "SIGN_IN_STARTS_PER_HOUR", SIGN_IN_LIMITS.hour), day: count(env, "SIGN_IN_STARTS_PER_DAY", SIGN_IN_LIMITS.day) },
  };
}

function isLoopbackIp(host: string): boolean {
  return host === "::1" || (host.startsWith("127.") && isIP(host) === 4);
}

export function isLoopbackHostname(host: string): boolean {
  return host === "localhost" || isLoopbackIp(host.replace(/^\[|\]$/g, ""));
}

function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

/** `BRANCH_CHECK_REPOS`: comma-separated `owner/repo` names. */
function branchCheckRepos(value: string | undefined): string[] {
  const repos = (value ?? "").split(",").map((r) => r.trim().toLowerCase()).filter(Boolean);
  const wrong = repos.find((r) => !/^[\w.-]+\/[\w.-]+$/.test(r));
  if (wrong) throw new Error(`BRANCH_CHECK_REPOS: ${wrong} is not owner/repo`);
  return repos;
}

/** `SUPPORT_EMAIL`: a plain address or unset. */
function support(value: string | undefined): string | null {
  const v = (value ?? "").trim();
  if (!v) return null;
  const email = supportEmail(v);
  if (!email) throw new Error(`SUPPORT_EMAIL ${v} is not an email address`);
  return email;
}

/** A whole number from 0 to 9999; `fallback` when unset or empty. */
function count(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = (env[name] ?? "").trim();
  if (!value) return fallback;
  if (!/^\d{1,4}$/.test(value)) throw new Error(`${name} ${value} is not a whole number (0 turns the limit off)`);
  return Number(value);
}

/** A whole number of days, or null for `off`. */
function days(env: NodeJS.ProcessEnv, name: string, fallback: string): number | null {
  const value = (env[name] ?? fallback).trim().toLowerCase();
  if (value === "off") return null;
  if (!/^\d{1,4}$/.test(value)) throw new Error(`${name} ${value} is not a whole number of days or off`);
  return Number(value);
}
