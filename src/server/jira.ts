import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import type { LinkedIssue, LinkedPage, PullRequest } from "./github.ts";
import type { ImageLink } from "./references.ts";
import { CLOSING, ID, MAX_REFS } from "./linear.ts";

/**
 * Jira issues a PR resolves, read with the project owner's Jira credentials (Settings → Jira).
 * Works with Jira Cloud (`*.atlassian.net`, email + API token) and self-hosted Jira Server or
 * Data Center (a personal access token, or a username with password). REST API v2, which both serve.
 * On Jira Cloud, the Confluence pages an issue links are read too, with the same account.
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

/**
 * The hosted service's way to Jira and to project webhooks: https whose connections only reach public addresses.
 * GET by default; a string body goes with the method the caller names. It never follows a redirect.
 */
export const publicFetch = ((url: string, init: RequestInit) =>
  new Promise<Response>((resolve, reject) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    if (typeof init.body === "string") headers["content-length"] = String(Buffer.byteLength(init.body));
    if (init.body != null && typeof init.body !== "string") return reject(new TypeError("publicFetch sends string bodies only"));
    const req = httpsRequest(url, { method: init.method ?? "GET", headers, lookup: publicOnly, signal: init.signal ?? undefined }, (res) => {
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
    req.end(init.body ?? undefined);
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
function failure(r: Answer<unknown>, app = "Jira"): JiraError {
  const j = r.json as { errorMessages?: unknown; message?: unknown; errors?: unknown } | null;
  // Jira says `errorMessages`, Confluence's v2 API `errors: [{ title }]`.
  const titles = Array.isArray(j?.errors) ? (j.errors as { title?: unknown }[]).map((e) => e?.title).filter((t) => typeof t === "string") : [];
  const said = Array.isArray(j?.errorMessages) ? j.errorMessages.filter((m) => typeof m === "string").join("; ") : titles.length ? titles.join("; ") : typeof j?.message === "string" ? j.message : "";
  const meaning =
    r.status === 401
      ? "user or token wrong"
      : r.status === 403
        ? "access refused (for Jira Cloud: a CAPTCHA after failed sign-ins, or an API token without access)"
        : r.json === null
          ? `the answer is not ${app}'s API (a sign-in page or a proxy in front of ${app}?)`
          : "";
  return new JiraError(`${app} ${r.status}: ${[said.slice(0, 300), meaning].filter(Boolean).join("; ") || "unexpected answer"}`);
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
type JiraIssue = { id?: string; key?: string; fields?: { project?: { key?: string }; summary?: string; description?: unknown; attachment?: Attachment[] } };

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

const MAX_PAGES = 3;
/** A spec page is a few thousand characters; the tester reads the start of a longer one. */
const MAX_PAGE_CHARS = 8000;

type PageRef = { id: string; kind: "pages" | "blogposts" };

/** The Confluence page or blog post a URL on this Atlassian site opens, or null. Confluence Cloud lives under `/wiki` of the Jira site. */
function pageRef(a: JiraAccess, raw: string): PageRef | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (!onJira(a, u)) return null;
  const path = u.pathname.slice(new URL(a.url).pathname.replace(/\/+$/, "").length);
  const page = /^\/wiki\/spaces\/[^/]+\/pages\/(?:edit-v2\/)?(\d+)(?:\/|$)/.exec(path);
  if (page) return { id: page[1] as string, kind: "pages" };
  const blog = /^\/wiki\/spaces\/[^/]+\/blog\/(?:\d{4}\/\d{2}\/\d{2}\/)?(\d+)(?:\/|$)/.exec(path);
  if (blog) return { id: blog[1] as string, kind: "blogposts" };
  // A share link (`/wiki/x/8QkxQQY`): the page id, little-endian, in base64 with `-` and `_` for `/` and `+`, trailing zeros cut.
  const tiny = /^\/wiki\/x\/([\w-]{1,11})$/.exec(path)?.[1];
  if (tiny) {
    const id = Buffer.from(tiny.replace(/-/g, "/").replace(/_/g, "+").padEnd(11, "A"), "base64").readBigUInt64LE();
    return id > 0n ? { id: String(id), kind: "pages" } : null;
  }
  const id = u.searchParams.get("pageId");
  if (/^\/wiki\/pages\/viewpage\.action$/.test(path) && id && /^\d+$/.test(id)) return { id, kind: "pages" };
  return null;
}

/** Confluence pages on this Atlassian site that a Jira description links (`[Spec|https://acme.atlassian.net/wiki/spaces/ENG/pages/123/Spec]`, or bare). */
export function confluenceRefs(a: JiraAccess, text: string): PageRef[] {
  const out: PageRef[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s|[\]<>"'()]+/gi)) {
    // A link at the end of a sentence: the full stop is no part of it.
    const ref = pageRef(a, m[0].replace(/[.,;:!?]+$/, ""));
    if (ref && !out.some((x) => x.id === ref.id)) out.push(ref);
  }
  return out;
}

type RemoteLink = { application?: { type?: string }; object?: { url?: string } };

async function remoteLinks(a: JiraAccess, key: string, net: JiraNet): Promise<RemoteLink[]> {
  const r = await call<RemoteLink[]>(a, `/rest/api/2/issue/${encodeURIComponent(key)}/remotelink`, net);
  if (r.status === 400 || r.status === 404) return [];
  if (r.status !== 200 || !Array.isArray(r.json)) throw failure(r);
  return r.json;
}

function linkedToGithub(links: RemoteLink[], urls: Set<string>): boolean {
  return links.some((l) => {
    try {
      const url = new URL(l.object?.url ?? "");
      if (url.origin !== "https://github.com" || url.username || url.password) return false;
      return urls.has(url.pathname.replace(/\/$/, "").toLowerCase());
    } catch {
      return false;
    }
  });
}

/** HTML's named characters a Confluence page uses: Latin-1 (`&aacute;`, U+00A0 to U+00FF, in order) and common punctuation. */
const LATIN1 =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
const ENTITIES: Record<string, string> = {
  ...Object.fromEntries(LATIN1.split(" ").map((n, i) => [n, String.fromCharCode(0xa0 + i)])),
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  sbquo: "‚",
  ldquo: "“",
  rdquo: "”",
  bdquo: "„",
  bull: "•",
  euro: "€",
  trade: "™",
  rarr: "→",
  larr: "←",
  harr: "↔",
  check: "✓",
};

/** Confluence's storage format (XHTML with `ac:` macros) as plain text: headings, list items, table cells and code survive, markup goes. */
export function storageText(xml: string): string {
  const text = xml
    // Code macros keep their text in CDATA, which may hold `<`.
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, c: string) => `\n${c.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}\n`)
    .replace(/<ri:attachment\b[^>]*\bri:filename="([^"]*)"[^>]*>/gi, "[image: $1]")
    .replace(/<h([1-6])\b[^>]*>/gi, (_, n: string) => `\n${"#".repeat(Number(n))} `)
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\b[^>]*>/gi, "\n")
    .replace(/<\/t[dh]>/gi, " | ")
    .replace(/<\/(p|h[1-6]|tr|div|table|ul|ol|blockquote|pre)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] !== "#") return ENTITIES[e] ?? m;
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    })
    .replace(/[ \t\u00a0]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const cut = "\n\n(cut here: the page goes on)";
  return text.length > MAX_PAGE_CHARS ? `${text.slice(0, MAX_PAGE_CHARS - cut.length)}${cut}` : text;
}

type Page = { spaceId?: string; title?: string; body?: { storage?: { value?: string } }; _links?: { webui?: string } };

/** One Confluence page, read with the Jira credentials (Atlassian Cloud: one account for both). A page it cannot read says why. */
async function confluencePage(a: JiraAccess, ref: PageRef, net: JiraNet, spaces: string[] | "any", unread?: string[]): Promise<LinkedPage | null> {
  const fallback = `${a.url}/wiki/pages/viewpage.action?pageId=${ref.id}`;
  try {
    const skip = () => {
      unread?.push(`Confluence page ${ref.id} not read. Allow its space in project Setup.`);
      return null;
    };
    if (!spaces.length) return skip();
    const path = (kind: PageRef["kind"]) => `/wiki/api/v2/${kind}/${ref.id}`;
    const first = await call<Page>(a, path(ref.kind), net);
    const kind = first.status === 404 && ref.kind === "pages" ? "blogposts" : ref.kind;
    const meta = kind === ref.kind ? first : await call<Page>(a, path(kind), net);
    if (meta.status !== 200 || !meta.json) throw failure(meta, "Confluence");
    const spaceId = meta.json.spaceId;
    if (!spaceId || !/^\d+$/.test(spaceId)) return skip();
    const space = await call<{ key?: string }>(a, `/wiki/api/v2/spaces/${spaceId}`, net);
    if (space.status !== 200 || (spaces !== "any" && !spaces.includes(space.json?.key?.toUpperCase() ?? ""))) return skip();
    const r = await call<Page>(a, `${path(kind)}?body-format=storage`, net);
    if (r.status !== 200 || !r.json) throw failure(r, "Confluence");
    if (r.json.spaceId !== spaceId) return skip();
    const webui = r.json._links?.webui;
    return { title: r.json.title ?? "", url: webui?.startsWith("/") ? `${a.url}/wiki${webui}` : fallback, text: storageText(r.json.body?.storage?.value ?? "") };
  } catch {
    unread?.push(`Confluence page ${ref.id} not read. Check the connected account's access to the page and its space.`);
    return null;
  }
}

/** The Confluence pages an issue links, from its description first, then from Jira's links. */
async function issuePages(a: JiraAccess, description: string, links: RemoteLink[], net: JiraNet, spaces: string[] | "any", unread?: string[]): Promise<LinkedPage[]> {
  // Confluence Cloud shares the Jira Cloud site and account.
  if (!new URL(a.url).hostname.toLowerCase().endsWith(".atlassian.net")) return [];
  const refs = confluenceRefs(a, description);
  for (const l of links) {
    const r = l.application?.type === "com.atlassian.confluence" && l.object?.url ? pageRef(a, l.object.url) : null;
    if (r && !refs.some((x) => x.id === r.id)) refs.push(r);
  }
  if (refs.length > MAX_PAGES) unread?.push(`${refs.length - MAX_PAGES} more Confluence pages not read. Each issue can include up to ${MAX_PAGES} pages.`);
  return (await Promise.all(refs.slice(0, MAX_PAGES).map((r) => confluencePage(a, r, net, spaces, unread)))).filter((p) => p !== null);
}

/**
 * The Jira issues a PR resolves, in the order it names them. Keys Jira does not know (or does not
 * show these credentials) are left out. Throws when Jira does not answer or refuses the credentials,
 * so the run can say it judged without them. A PR that names no key costs no request.
 * `scope.local`: gespann lite, where the one local user tests their own branch and nothing is
 * published, so every Jira project and Confluence space the connected account sees counts.
 */
export async function jiraIssues(
  a: JiraAccess, pull: Pick<PullRequest, "title" | "body" | "head">, net: JiraNet = {},
  scope: { projects?: string[]; spaces?: string[]; githubPaths?: string[]; unread?: string[]; onProjectNotAllowed?: () => void; local?: boolean } = {},
): Promise<LinkedIssue[]> {
  const paths = new Set(scope.githubPaths);
  const issuePath = (id: string) => `/rest/api/2/issue/${encodeURIComponent(id)}`;
  const candidates = await Promise.all(jiraRefs(pull, a.url).map(async (ref) => {
    const allowedKey = scope.local || scope.projects?.includes(ref.split("-")[0]!);
    // Lite needs no link to GitHub; the links only add Confluence pages, so a Jira that refuses them costs no issue.
    const links = scope.local ? await remoteLinks(a, ref, net).catch(() => []) : await remoteLinks(a, ref, net);
    const linked = linkedToGithub(links, paths);
    const skip = () => {
      scope.unread?.push(scope.local
        ? `Jira issue goal ${ref} not read. Check the key and whether the connected account can read it.`
        : `Jira issue goal ${ref} not read. Link the issue to this PR or repository in Jira, or allow its project in project Setup.`);
      return null;
    };
    const notAllowed = () => {
      scope.onProjectNotAllowed?.();
      return skip();
    };
    if (!linked && !allowedKey) return notAllowed();
    const meta = await call<JiraIssue>(a, `${issuePath(ref)}?fields=project`, net);
    if (meta.status === 404 || meta.status === 400) return skip();
    if (meta.status !== 200 || !meta.json) throw failure(meta);
    const { id, key, fields } = meta.json;
    if (!id || !/^\d+$/.test(id) || !key) return skip();
    const project = fields?.project?.key;
    const allowedProject = scope.local || (allowedKey && scope.projects?.includes(project?.toUpperCase() ?? ""));
    if (!linked && !allowedProject) return notAllowed();
    return { id, key, project, links };
  }));
  const found = new Map(candidates.filter((c) => c !== null).map((c) => [c.id, c]));
  if (found.size > MAX_ISSUES) scope.unread?.push(`Jira issues ${[...found.values()].slice(MAX_ISSUES).map((c) => c.key).join(", ")} not read. A run can include up to ${MAX_ISSUES} Jira issues.`);
  return (await Promise.all([...found.values()].slice(0, MAX_ISSUES).map(async ({ id, key, project, links }): Promise<LinkedIssue | null> => {
    const r = await call<JiraIssue>(a, `${issuePath(id)}?fields=project,summary,description,attachment`, net);
    if (r.status === 404 || r.status === 400) {
      scope.unread?.push(`Jira issue goal ${key} not read. Check whether the connected account can still read it.`);
      return null;
    }
    if (r.status !== 200 || !r.json?.key) throw failure(r);
    const { fields } = r.json;
    if (r.json.key !== key || fields?.project?.key !== project) {
      scope.unread?.push(`Jira issue goal ${key} not read. Its project changed during lookup.`);
      return null;
    }
    const body = typeof fields?.description === "string" ? fields.description : "";
    const images = jiraImages(a, body, Array.isArray(fields?.attachment) ? fields.attachment : [], key);
    const pages = await issuePages(a, body, links, net, scope.local ? "any" : scope.spaces ?? [], scope.unread);
    return { ref: key, title: fields?.summary ?? "", body, url: `${a.url}/browse/${key}`, ...(images.length ? { images } : {}), ...(pages.length ? { pages } : {}) };
  }))).filter((i) => i !== null);
}
