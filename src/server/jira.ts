import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import type { LinkedIssue, PullRequest } from "./github.ts";
import type { ImageLink } from "./references.ts";
import { CLOSING, ID, MAX_REFS } from "./linear.ts";

/**
 * Jira issues a PR resolves, read with the project owner's Jira credentials (Settings → Jira).
 * Works with Jira Cloud (`*.atlassian.net`, email + API token) and self-hosted Jira Server or
 * Data Center (a personal access token, or a username with password). REST API v2, which both serve.
 */

const MAX_ISSUES = 5;
/** Jira's answers here are a few KB; more is no Jira, and a user-supplied endpoint must not fill the server's memory. */
const MAX_BYTES = 1 << 20;

export class JiraError extends Error {}

/** How gespann reaches a Jira. */
export interface JiraAccess {
  /** `https://acme.atlassian.net`, or a self-hosted Jira with its context path (`https://jira.acme.com/jira`). */
  url: string;
  /** Email (Jira Cloud) or username (Server); with it the token goes as Basic auth. Empty: the token is a personal access token (Bearer). */
  user: string;
  token: string;
}

/** The Jira a connection opens, shown in Settings. */
export interface JiraSite {
  url: string;
  title: string;
  deployment: "Cloud" | "Server";
  /** Who the credentials belong to. */
  user: string;
}

export type Lookup = (host: string) => Promise<string[]>;

/** How requests to Jira go out. */
export interface JiraNet {
  fetchImpl?: typeof fetch;
  /** `JIRA_ALLOW_PRIVATE=1`: a self-hosted gespann may reach a Jira in its private network, also over http. */
  allowPrivate?: boolean;
  /** Resolves a host name to its addresses (tests pass a fake). */
  lookup?: Lookup;
}

/** The base URL of a Jira from what someone pastes: an issue link or a page of it works too. */
export function jiraBaseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new JiraError("enter your Jira's address, e.g. https://acme.atlassian.net or https://jira.acme.com");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new JiraError("a Jira address starts with https://");
  if (u.username || u.password) throw new JiraError("put the user and the token in their own fields, not into the address");
  // Jira Cloud has no context path; a self-hosted Jira may (`/jira`), so only the known page paths go.
  const cut = u.pathname.search(/\/(browse|secure|projects|plugins|issues|rest|jira\/(software|core|servicedesk|your-work|dashboards|for-you))(\/|$)/i);
  const path = u.hostname.toLowerCase().endsWith(".atlassian.net") ? "" : (cut < 0 ? u.pathname : u.pathname.slice(0, cut)).replace(/\/+$/, "");
  return `${u.protocol}//${u.host}${path}`;
}

/** Addresses the hosted service must not reach on someone's behalf: its own network, the cloud metadata service, loopback. */
const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const)
  PRIVATE.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  PRIVATE.addSubnet(net, prefix, "ipv6");
// IPv4-mapped addresses (`::ffff:127.0.0.1`) are checked against the IPv4 ranges by BlockList itself.

const systemLookup: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address);

export const isPrivate = (a: string) => PRIVATE.check(a, isIP(a) === 6 ? "ipv6" : "ipv4");

/** Resolves for the connection itself and refuses private addresses, so a name cannot resolve to a public address for the check and a private one for the call. */
const publicOnly: LookupFunction = (host, options, done) => {
  dnsLookup(host, { all: true, family: options.family }).then(
    (addrs) => {
      const bad = addrs.find((a) => isPrivate(a.address));
      if (!addrs.length || bad) return done(Object.assign(new Error(`${host} resolves to a private address`), { code: "EPRIVATE" }), "", 4);
      if (options.all) return (done as unknown as (e: null, a: typeof addrs) => void)(null, addrs);
      done(null, addrs[0]!.address, addrs[0]!.family);
    },
    (err: Error) => done(err as NodeJS.ErrnoException, "", 4),
  );
};

/** The hosted service's way to Jira: https whose connections only reach public addresses. */
export const publicFetch = ((url: string, init: RequestInit) =>
  new Promise<Response>((resolve, reject) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const req = httpsRequest(url, { method: "GET", headers, lookup: publicOnly, signal: init.signal ?? undefined }, (res) => {
      try {
        const out = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) out.set(k, Array.isArray(v) ? v.join(", ") : v);
        const status = res.statusCode ?? 502;
        // A Response may not carry a body with these statuses.
        const empty = status === 204 || status === 205 || status === 304;
        if (empty) res.resume();
        resolve(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream), { status, headers: out }));
      } catch (err) {
        res.destroy();
        reject(err as Error);
      }
    });
    req.on("error", reject);
    req.end();
  })) as typeof fetch;

/** Refuses a Jira URL the server may not call: on the hosted service only https to public addresses. */
async function reachable(url: string, net: JiraNet): Promise<void> {
  if (net.allowPrivate) return;
  const u = new URL(url);
  if (u.protocol !== "https:") throw new JiraError("gespann reaches Jira over https only");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host)
    ? [host]
    : await (net.lookup ?? systemLookup)(host).catch(() => {
        throw new JiraError(`${host} does not resolve`);
      });
  if (!addrs.length || addrs.some(isPrivate)) {
    throw new JiraError(`${host} is in a private network, which gespann cannot reach; a self-hosted gespann inside that network can (JIRA_ALLOW_PRIVATE=1)`);
  }
}

/** The Authorization header for this Jira. */
export function jiraAuth(a: JiraAccess): string {
  return a.user ? `Basic ${Buffer.from(`${a.user}:${a.token}`).toString("base64")}` : `Bearer ${a.token}`;
}

/** Whether a URL is on this Jira (its host and context path), so its credentials may go with it. */
export function onJira(a: JiraAccess, url: URL): boolean {
  const base = new URL(a.url);
  const path = base.pathname.replace(/\/+$/, "");
  return url.origin === base.origin && (path === "" || url.pathname === path || url.pathname.startsWith(`${path}/`));
}

type Answer<T> = { status: number; json: T | null };

async function call<T>(a: JiraAccess, path: string, net: JiraNet): Promise<Answer<T>> {
  const url = `${a.url}${path}`;
  await reachable(url, net);
  const auth = jiraAuth(a);
  let res: Response;
  try {
    // No redirects: each hop would skip the address check.
    res = await (net.fetchImpl ?? (net.allowPrivate ? fetch : publicFetch))(url, { headers: { Accept: "application/json", Authorization: auth, "User-Agent": "gespann" }, redirect: "manual", signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new JiraError(`Jira at ${a.url} did not answer (${(err as Error).message})`);
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new JiraError(`Jira ${res.status}: ${a.url} redirects${res.headers.get("location") ? ` to ${res.headers.get("location")}` : ""}; enter the address it redirects to`);
  }
  const text = await capped(res, a.url);
  try {
    return { status: res.status, json: JSON.parse(text) as T };
  } catch {
    return { status: res.status, json: null };
  }
}

/** The answer's text, at most MAX_BYTES. */
async function capped(res: Response, site: string): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  try {
    for (;;) {
      const { done, value } = (await reader?.read()) ?? { done: true, value: undefined };
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader?.cancel();
        throw new JiraError(`Jira at ${site} answered with more than ${MAX_BYTES >> 20} MB, which is no Jira API answer`);
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof JiraError) throw err;
    throw new JiraError(`Jira at ${site} broke off its answer (${(err as Error).message})`);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Jira's own error text, or what a status means for a connection. */
function failure(r: Answer<unknown>): JiraError {
  const j = r.json as { errorMessages?: unknown; message?: unknown } | null;
  const said = Array.isArray(j?.errorMessages) ? j.errorMessages.filter((m) => typeof m === "string").join("; ") : typeof j?.message === "string" ? j.message : "";
  const meaning =
    r.status === 401
      ? "user or token wrong"
      : r.status === 403
        ? "access refused (for Jira Cloud: a CAPTCHA after failed sign-ins, or an API token without access)"
        : r.json === null
          ? "the answer is not Jira's API (a sign-in page or a proxy in front of Jira?)"
          : "";
  return new JiraError(`Jira ${r.status}: ${[said.slice(0, 300), meaning].filter(Boolean).join("; ") || "unexpected answer"}`);
}

/** Checks the credentials and names the Jira they open; throws when Jira refuses them. */
export async function jiraSite(a: JiraAccess, net: JiraNet = {}): Promise<JiraSite> {
  const me = await call<{ displayName?: string; name?: string; emailAddress?: string }>(a, "/rest/api/2/myself", net);
  if (me.status !== 200 || !me.json) throw failure(me);
  const info = await call<{ serverTitle?: string; deploymentType?: string }>(a, "/rest/api/2/serverInfo", net);
  if (info.status !== 200 || !info.json) throw failure(info);
  return {
    url: a.url,
    title: info.json.serverTitle || new URL(a.url).host,
    deployment: info.json.deploymentType === "Cloud" ? "Cloud" : "Server",
    user: me.json.displayName || me.json.name || me.json.emailAddress || a.user,
  };
}

/** `jira.acme.com/jira` of `https://jira.acme.com/jira/`, to compare links with the connected Jira. */
const site = (url: string) => url.replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();

/**
 * Jira issue keys (`ENG-123`) this PR resolves: a key in the branch name or the title, and in the
 * description after a closing word (`Fixes ENG-123`, `Closes https://acme.atlassian.net/browse/ENG-123`,
 * `Fixes [any text](…/browse/ENG-123)`). A link into another Jira does not count, nor does a bare
 * mention (`see ENG-123`). Candidates only: Jira says which exist.
 */
export function jiraRefs(pull: Pick<PullRequest, "title" | "body" | "head">, base: string): string[] {
  const out: string[] = [];
  const add = (id: string | undefined) => {
    const up = (id ?? "").toUpperCase();
    if (up && !out.includes(up) && out.length < MAX_REFS) out.push(up);
  };
  for (const m of pull.head.ref.matchAll(new RegExp(String.raw`(?:^|[/_.-])${ID}(?=$|[/_.-])`, "g"))) add(m[1]);
  for (const m of pull.title.matchAll(new RegExp(String.raw`(?<![\w-])${ID}(?![\w-])`, "g"))) add(m[1]);
  const url = String.raw`(https?://[^\s()<>[\]]+?)/browse/${ID}(?![\w])`;
  const body = new RegExp(String.raw`\b${CLOSING}\s*:?\s+(?:\[(?:[^[\]\n]|\[[^[\]\n]*\])*\]\(${url}|${url}|${ID}(?![\w]))`, "gi");
  for (const m of (pull.body ?? "").matchAll(body)) {
    const linked = m[1] ?? m[3];
    if (linked && site(linked) !== site(base)) continue;
    add(m[2] ?? m[4] ?? m[5]);
  }
  return out;
}

type Attachment = { filename?: string; content?: string; mimeType?: string };
type JiraIssue = { key?: string; fields?: { summary?: string; description?: unknown; attachment?: Attachment[] } };

/**
 * Images in a description in Jira's wiki markup: `!screenshot.png!`, `!screenshot.png|width=600,alt="Target"!`,
 * `!https://…/mock.png!`. A file name is the issue's attachment of that name; only attachments on this Jira count.
 */
export function jiraImages(a: JiraAccess, description: string, attachments: Attachment[], from: string): ImageLink[] {
  const out: ImageLink[] = [];
  for (const m of description.matchAll(/!([^!\s|][^!\n|]*?)(?:\|([^!\n]*))?!/g)) {
    const name = (m[1] as string).trim();
    const alt = /alt="([^"]*)"/.exec(m[2] ?? "")?.[1] ?? name;
    if (/^https:\/\//i.test(name)) {
      // Somewhere else: read without the Jira credentials.
      out.push({ url: name, alt, from, private: true });
      continue;
    }
    const file = attachments.find((x) => x.filename === name && x.content && (!x.mimeType || x.mimeType.startsWith("image/")));
    if (!file?.content) continue;
    try {
      if (onJira(a, new URL(file.content))) out.push({ url: file.content, alt, from, tracker: "jira", private: true });
    } catch {
      // No URL: no image.
    }
  }
  return out;
}

/**
 * The Jira issues a PR resolves, in the order it names them. Keys Jira does not know (or does not
 * show these credentials) are left out. Throws when Jira does not answer or refuses the credentials,
 * so the run can say it judged without them. A PR that names no key costs no request.
 */
export async function jiraIssues(a: JiraAccess, pull: Pick<PullRequest, "title" | "body" | "head">, net: JiraNet = {}): Promise<LinkedIssue[]> {
  const refs = jiraRefs(pull, a.url);
  const answers = await Promise.all(refs.map((id) => call<JiraIssue>(a, `/rest/api/2/issue/${encodeURIComponent(id)}?fields=summary,description,attachment`, net)));
  const found = new Map<string, LinkedIssue>();
  for (const r of answers) {
    // 404: no such issue, or one these credentials may not see; 400: not a valid key in this Jira.
    if (r.status === 404 || r.status === 400) continue;
    if (r.status !== 200 || !r.json?.key) throw failure(r);
    const { key, fields } = r.json;
    if (found.has(key)) continue;
    const body = typeof fields?.description === "string" ? fields.description : "";
    const images = jiraImages(a, body, Array.isArray(fields?.attachment) ? fields.attachment : [], key);
    found.set(key, { ref: key, title: fields?.summary ?? "", body, url: `${a.url}/browse/${key}`, ...(images.length ? { images } : {}) });
  }
  return [...found.values()].slice(0, MAX_ISSUES);
}
