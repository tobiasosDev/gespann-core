import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Config } from "./config.ts";
import type { Db, Project, Run, StoredWebhook } from "./db.ts";
import { unshown } from "../verify/verdict.ts";
import { issuesOf, judgedOf } from "./issues.ts";
import { isPrivate, type Lookup, publicFetch } from "./jira.ts";
import { seal } from "./openrouter.ts";
import { openStoredSecret } from "./rotate-secrets.ts";

/**
 * A project's outgoing webhook (docs/webhooks.md): when a run ends with an outcome the project chose, gespann
 * POSTs a small JSON summary, signed with the project's secret. A receiver that is down never holds up or fails
 * the run; gespann tries a few times and records the last delivery for the Setup page.
 */

export const WEBHOOK_VERSION = 1;
export const WEBHOOK_OUTCOMES = ["PASS", "FAIL", "BLOCKED", "SKIP"] as const;
export type WebhookOutcome = (typeof WEBHOOK_OUTCOMES)[number];
export const DEFAULT_OUTCOMES: WebhookOutcome[] = ["FAIL", "BLOCKED"];
export type WebhookEvent = "run.finished" | "webhook.test";

/** Attempts per delivery, and the waits between them. */
export const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [2_000, 8_000];
const TIMEOUT_MS = 10_000;
const MAX_URL = 2_000;
const MAX_ISSUES = 10;
const MAX_TEXT = 300;

export class WebhookError extends Error {}

/** How deliveries go out. Tests pass a fake fetch, lookup, sleep and clock. */
export interface WebhookNet {
  fetchImpl?: typeof fetch;
  lookup?: Lookup;
  /** `WEBHOOK_ALLOW_PRIVATE=1`: a self-hosted gespann may deliver into its private network, also over http. */
  allowPrivate?: boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** MAX_ATTEMPTS unless set; "Send test" tries once, so the page answers quickly. */
  attempts?: number;
}

/** The URL someone entered, checked: https, no credentials in it, not too long. */
export function webhookUrl(raw: unknown, allowPrivate = false): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) throw new WebhookError("url: enter the address that receives the webhook");
  if (text.length > MAX_URL) throw new WebhookError(`url: at most ${MAX_URL} characters`);
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new WebhookError("url: enter a full address, e.g. https://example.com/gespann");
  }
  if (u.protocol !== "https:" && !(allowPrivate && u.protocol === "http:")) throw new WebhookError("url: the address must start with https://");
  if (u.username || u.password) throw new WebhookError("url: remove the user name and password from the address");
  u.hash = "";
  return u.toString();
}

/** What the page shows of a saved URL: the host only, since the path often holds a token. */
export function urlHint(url: string): string {
  const u = new URL(url);
  return u.pathname === "/" && !u.search ? u.origin : `${u.origin}/…`;
}

/** The outcomes that fire, from a request; at least one. */
export function webhookOutcomes(raw: unknown): WebhookOutcome[] {
  if (!Array.isArray(raw)) throw new WebhookError("outcomes: a list of PASS, FAIL, BLOCKED and SKIP");
  const out = WEBHOOK_OUTCOMES.filter((o) => raw.includes(o));
  if (raw.some((o) => !WEBHOOK_OUTCOMES.includes(o as WebhookOutcome))) throw new WebhookError("outcomes: only PASS, FAIL, BLOCKED and SKIP");
  if (!out.length) throw new WebhookError("outcomes: choose at least one outcome");
  return out;
}

const systemLookup: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address);

/** Refuses an address the server may not call: on a public instance only https to public addresses. */
export async function reachable(url: string, net: WebhookNet): Promise<void> {
  if (net.allowPrivate) return;
  const u = new URL(url);
  if (u.protocol !== "https:") throw new WebhookError("gespann sends webhooks over https only");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host)
    ? [host]
    : await (net.lookup ?? systemLookup)(host).catch(() => {
        throw new WebhookError(`${host} does not resolve`);
      });
  if (!addrs.length || addrs.some(isPrivate)) throw new WebhookError(`${host} is in a private network, which gespann does not send to`);
}

/** What a finished run tells a receiver, and what a server module hears in `runEnded` (extension.ts ModuleRunEnd). */
export interface RunSummary {
  outcome: WebhookOutcome;
  repo: string;
  pr: { number: number; title: string | null; url: string | null };
  head: string;
  base_ref: string;
  checks: { passed: number; failed: number; blocked: number; not_applicable: number };
  /** What failed or was blocked, first things first; at most 10, each text at most 300 characters. */
  issues: { kind: string; text: string }[];
  run_url: string;
}

const cut = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s);

/** The summary of a run with a verdict; null for a run without one (not tested, merge conflict, cancelled). */
export function runSummary(run: Run, p: Pick<Project, "repo" | "source">, baseUrl: string): RunSummary | null {
  if (!run.outcome || run.conflict || run.obsolete || run.status === "cancelled" || run.status === "failed") return null;
  const judged = judgedOf(run);
  const checks = { passed: 0, failed: 0, blocked: 0, not_applicable: 0 };
  for (const c of judged?.verdict?.checks ?? []) {
    if (c.result === "pass") checks.passed++;
    else if (c.result === "fail") checks.failed++;
    else if (c.result === "blocked") checks.blocked++;
    else checks.not_applicable++;
  }
  // A failure that also happened on the base branch is no fault of the PR: a receiver should not page anyone for it.
  // Unless it is why the run is BLOCKED: no focus check passed, so it is the only thing to act on.
  const reason = run.outcome === "BLOCKED" && unshown(judged?.verdict?.checks ?? []);
  const issues = issuesOf(run, judged)
    .filter((i) => reason || i.kind !== "pre_existing")
    .slice(0, MAX_ISSUES)
    .map((i) => ({ kind: i.kind, text: cut(i.text) }));
  return {
    outcome: run.outcome,
    repo: p.repo,
    pr: { number: run.pr, title: run.title, url: p.source ? null : `https://github.com/${p.repo}/pull/${run.pr}` },
    head: run.head,
    base_ref: run.base_ref,
    checks,
    issues,
    run_url: `${baseUrl}/runs/${run.id}`,
  };
}

/** A sample run for "Send test" when the project has no run with a verdict yet. */
export function sampleSummary(p: Pick<Project, "repo" | "source">, baseUrl: string): RunSummary {
  return {
    outcome: "FAIL",
    repo: p.repo,
    pr: { number: 1, title: "Test delivery from gespann", url: p.source ? null : `https://github.com/${p.repo}/pull/1` },
    head: "0000000000000000000000000000000000000000",
    base_ref: "main",
    checks: { passed: 2, failed: 1, blocked: 0, not_applicable: 0 },
    issues: [{ kind: "check_failed", text: "This is a test delivery. A real one lists what failed or was blocked." }],
    run_url: `${baseUrl}/runs/0`,
  };
}

/** The JSON body, exactly as signed. */
export function webhookBody(event: WebhookEvent, delivery: string, sentAt: string, s: RunSummary): string {
  return JSON.stringify({ version: WEBHOOK_VERSION, event, delivery, sent_at: sentAt, ...(event === "webhook.test" && { test: true }), ...s });
}

/** `v1=<hex>`: HMAC-SHA256 with the project's secret over `<timestamp>.<raw body>`. */
export function signature(secret: string, timestamp: number, body: string): string {
  return `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export const newSecret = () => `whsec_${randomBytes(24).toString("base64url")}`;

export interface DeliveryResult {
  at: string;
  event: WebhookEvent;
  /** The receiver's last HTTP status; 0 when it never answered. */
  status: number;
  ok: boolean;
  attempts: number;
  error: string | null;
}

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * POSTs one event, up to MAX_ATTEMPTS times while the receiver is down or its name does not resolve, answers 408,
 * 429 or 5xx. A redirect is not followed: the next hop would skip the address check. Never throws.
 */
export async function deliver(url: string, secret: string, event: WebhookEvent, s: RunSummary, net: WebhookNet = {}): Promise<DeliveryResult> {
  const now = net.now ?? Date.now;
  const delivery = randomUUID();
  const body = webhookBody(event, delivery, new Date(now()).toISOString(), s);
  const done = (status: number, ok: boolean, attempts: number, error: string | null): DeliveryResult => ({ at: new Date(now()).toISOString(), event, status, ok, attempts, error });
  // A literal address is checked here: the guarded transport resolves (and checks) host names only, inside each timed attempt.
  if (!net.allowPrivate) {
    const u = new URL(url);
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (u.protocol !== "https:") return done(0, false, 0, "gespann sends webhooks over https only");
    if (isIP(host) && isPrivate(host)) return done(0, false, 0, `${host} is in a private network, which gespann does not send to`);
  }
  const send = net.fetchImpl ?? (net.allowPrivate ? fetch : publicFetch);
  let status = 0;
  let error: string | null = null;
  const attempts = Math.max(1, Math.min(MAX_ATTEMPTS, net.attempts ?? MAX_ATTEMPTS));
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const timestamp = Math.floor(now() / 1000);
    let retry = true;
    try {
      const res = await send(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": `gespann-webhook/${WEBHOOK_VERSION}`,
          "X-Gespann-Event": event,
          "X-Gespann-Delivery": delivery,
          "X-Gespann-Timestamp": String(timestamp),
          "X-Gespann-Signature": signature(secret, timestamp, body),
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => {});
      status = res.status;
      if (status >= 200 && status < 300) return done(status, true, attempt, null);
      if (status >= 300 && status < 400) {
        error = `the receiver answered ${status} (a redirect); enter the address it redirects to`;
        retry = false;
      } else {
        error = `the receiver answered ${status}`;
        retry = status === 408 || status === 429 || status >= 500;
      }
    } catch (err) {
      status = 0;
      const e = err as Error & { code?: string; cause?: { code?: string } };
      error = e.code === "EPRIVATE" || e.cause?.code === "EPRIVATE" ? "the address resolves to a private network, which gespann does not send to" : e.name === "TimeoutError" ? `the receiver did not answer within ${TIMEOUT_MS / 1000} s` : `the receiver could not be reached (${e.code ?? e.message})`;
      retry = e.code !== "EPRIVATE" && e.cause?.code !== "EPRIVATE";
    }
    if (!retry || attempt === attempts) return done(status, false, attempt, error);
    await (net.sleep ?? sleepMs)(BACKOFF_MS[attempt - 1] ?? BACKOFF_MS.at(-1)!);
  }
  return done(status, false, attempts, error);
}

/** What the Setup page shows: never the URL's path or the secret. */
export interface WebhookView {
  url_hint: string;
  outcomes: WebhookOutcome[];
  created: string;
  last: DeliveryResult | null;
}

export function webhookView(w: StoredWebhook | undefined): WebhookView | null {
  if (!w) return null;
  return {
    url_hint: w.url_hint,
    outcomes: JSON.parse(w.outcomes) as WebhookOutcome[],
    created: w.created,
    last: w.last ? (JSON.parse(w.last) as DeliveryResult) : null,
  };
}

/** Saves a project's webhook; a new one gets a new secret, returned once. Editing keeps the secret unless asked. */
export function saveWebhook(db: Db, config: Pick<Config, "sessionSecret">, projectId: number, url: string, outcomes: WebhookOutcome[], newKey: boolean): string | null {
  const existing = db.webhook(projectId);
  const secret = !existing || newKey ? newSecret() : null;
  db.setWebhook(projectId, {
    url: seal(config.sessionSecret, url),
    url_hint: urlHint(url),
    secret: secret ? seal(config.sessionSecret, secret) : existing!.secret,
    outcomes: JSON.stringify(outcomes),
  });
  return secret;
}

export interface WebhookDeps {
  db: Db;
  config: Pick<Config, "baseUrl" | "sessionSecret" | "previousSessionSecret" | "webhookAllowPrivate">;
  fetch?: typeof fetch;
  lookup?: Lookup;
  /** Tests: no real waits. */
  sleep?: (ms: number) => Promise<void>;
}

const netOf = (d: WebhookDeps): WebhookNet => ({ fetchImpl: d.fetch, lookup: d.lookup, allowPrivate: d.config.webhookAllowPrivate, sleep: d.sleep });

function opened(d: WebhookDeps, w: StoredWebhook): { url: string; secret: string } | null {
  try {
    return { url: openStoredSecret(d.config, w.url), secret: openStoredSecret(d.config, w.secret) };
  } catch {
    return null;
  }
}

/**
 * "Send test" deliveries this process has under way at once; one more is refused. Verdicts have no cap here: the
 * run notice queue (jobs.ts drainRunNotices) bounds them and keeps the rest queued.
 */
export const MAX_TESTS = 4;
let tests = 0;

/** Thrown when "Send test" is refused because MAX_TESTS are under way; nothing was sent or recorded. */
export class WebhookBusy extends Error {}

/** Sends one event to the project's webhook and records the result. Never throws. */
export async function sendWebhook(d: WebhookDeps, projectId: number, event: WebhookEvent, s: RunSummary, attempts?: number): Promise<DeliveryResult | null> {
  const w = d.db.webhook(projectId);
  if (!w) return null;
  const o = opened(d, w);
  const result: DeliveryResult = o
    ? await deliver(o.url, o.secret, event, s, { ...netOf(d), attempts })
    : { at: new Date().toISOString(), event, status: 0, ok: false, attempts: 0, error: "the webhook cannot be opened with this SESSION_SECRET; add it again" };
  d.db.noteWebhookDelivery(projectId, JSON.stringify(result));
  if (!result.ok) console.error(JSON.stringify({ level: "error", at: "webhook", project: projectId, event, status: result.status, attempts: result.attempts, message: result.error }));
  return result;
}

/** "Send test": the newest run with a verdict, or a sample, sent once with event `webhook.test`. */
export async function testWebhook(d: WebhookDeps, p: Project): Promise<DeliveryResult | null> {
  if (tests >= MAX_TESTS) throw new WebhookBusy("too many test messages are being sent right now; try again in a minute");
  tests++;
  try {
    const run = d.db.runs(p.id, 20).map((r) => runSummary(r, p, d.config.baseUrl)).find((s) => s !== null);
    return await sendWebhook(d, p.id, "webhook.test", run ?? sampleSummary(p, d.config.baseUrl), 1);
  } finally {
    tests--;
  }
}

/** After a run ended: sends it when the project has a webhook and its outcome is one that fires. */
export async function runWebhook(d: WebhookDeps, p: Project, run: Run): Promise<DeliveryResult | null> {
  const w = d.db.webhook(p.id);
  if (!w) return null;
  const s = runSummary(run, p, d.config.baseUrl);
  if (!s || !(JSON.parse(w.outcomes) as string[]).includes(s.outcome)) return null;
  return sendWebhook(d, p.id, "run.finished", s);
}
