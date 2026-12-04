import { GRANT_CHECK_MESSAGE } from "./roles.ts";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { html, raw } from "hono/html";
import type { Env } from "./app.ts";
import type { Config } from "./config.ts";
import { ACCESS_SECONDS, type Db, type OAuthScope, type User } from "./db.ts";
import { pageCss, type PageFonts } from "./page-style.ts";
import { boundedBody } from "./request-body.ts";

/**
 * OAuth 2.1 sign-in for the MCP endpoint, as the MCP authorization spec describes it: Claude Code and
 * Codex find the server through the protected-resource metadata, register themselves (dynamic client
 * registration), send the user through gespann's GitHub sign-in and a consent page, and get a
 * short-lived access token plus a refresh token. Clients are public (PKCE S256, no secret). A client
 * id carries its own name and redirect URIs, signed with SESSION_SECRET, so registering writes nothing.
 */

const SCOPES = ["read", "write"];

function parseScope(value: string): OAuthScope | null {
  const scopes = new Set(value.trim().split(/ +/));
  if ([...scopes].some((scope) => !SCOPES.includes(scope))) return null;
  return scopes.has("write") ? "read write" : "read";
}
const CODE_SECONDS = 300;
const OAUTH_BODY_BYTES = 16 * 1024;
const NEXT_COOKIE = "gs_next";

interface Client {
  id: string;
  name: string;
  redirects: string[];
  scope: OAuthScope;
}

const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");
const sha256 = (s: string) => createHash("sha256").update(s).digest();
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const BAD_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:", "about:"]);

/** https anywhere, http only on loopback (RFC 8252), or an app's own scheme (cursor://, vscode://). */
function redirectAllowed(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || BAD_SCHEMES.has(u.protocol)) return false;
  if (u.protocol === "http:") return LOOPBACK.has(u.hostname);
  return true;
}

/** Loopback redirects may use any port (RFC 8252 7.3); everything else matches exactly. */
function redirectMatches(registered: string, asked: string): boolean {
  if (registered === asked) return true;
  try {
    if (!redirectAllowed(registered) || !redirectAllowed(asked) || new URL(registered).protocol !== "http:") return false;
  } catch {
    return false;
  }
  const portless = (s: string) => s.replace(/^(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))(?::\d{1,5})?(?=[/?]|$)/, "$1");
  return portless(registered) === portless(asked);
}

/** RFC 7636: 43 to 128 unreserved characters; an S256 challenge is 43 base64url characters. */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

export function mountOAuth(app: Hono<Env>, d: { config: Config; db: Db; access: (user: User) => Promise<string>; fonts?: PageFonts }): void {
  const { config, db } = d;
  const base = config.baseUrl;
  const resource = `${base}/mcp`;
  const sign = (s: string) => createHmac("sha256", config.sessionSecret).update(`oauth:${s}`).digest("base64url").slice(0, 22);

  const clientOf = (id: string): Client | null => {
    const m = /^gsc_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{22})$/.exec(id);
    if (!m) return null;
    const want = Buffer.from(sign(m[1]!));
    if (!timingSafeEqual(want, Buffer.from(m[2]!))) return null;
    try {
      const { n, r, s } = JSON.parse(Buffer.from(m[1]!, "base64url").toString()) as { n: string; r: string[]; s?: OAuthScope };
      return { id, name: n, redirects: r, scope: s ?? "read write" };
    } catch {
      return null;
    }
  };

  /** RFC 8707: the resource, when given, has to be this MCP endpoint. */
  const resourceOk = (r: string | undefined) => !r || [resource, `${resource}/`, base, `${base}/`].includes(r);
  const cors = (c: Context) => {
    c.header("Access-Control-Allow-Origin", "*");
    c.header("Access-Control-Allow-Headers", "Content-Type, Authorization, MCP-Protocol-Version");
    c.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  };
  const oauthError = (c: Context, status: 400 | 401 | 413 | 503, error: string, description: string) => {
    cors(c);
    c.header("Cache-Control", "no-store");
    return c.json({ error, error_description: description }, status);
  };

  const oauthBody = boundedBody(OAUTH_BODY_BYTES, (c) => oauthError(c, 413, "invalid_request", "request body too large"));

  const protectedResource = (c: Context) => {
    cors(c);
    return c.json({ resource, authorization_servers: [base], scopes_supported: SCOPES, bearer_methods_supported: ["header"], resource_name: "gespann" });
  };
  app.get("/.well-known/oauth-protected-resource", protectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResource);
  app.get("/.well-known/oauth-authorization-server", (c) => {
    cors(c);
    return c.json({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      scopes_supported: SCOPES,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
    });
  });
  app.on("OPTIONS", ["/.well-known/*", "/oauth/register", "/oauth/token"], (c) => {
    cors(c);
    return c.body(null, 204);
  });

  // RFC 7591 dynamic client registration. Public clients only.
  app.post("/oauth/register", oauthBody, async (c) => {
    let body: { redirect_uris?: unknown; client_name?: unknown; scope?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return oauthError(c, 400, "invalid_client_metadata", "send the client metadata as JSON");
    }
    const redirects = body?.redirect_uris;
    if (!Array.isArray(redirects) || !redirects.length || redirects.length > 5 || !redirects.every((r) => typeof r === "string" && r.length <= 500 && redirectAllowed(r)))
      return oauthError(c, 400, "invalid_redirect_uri", "redirect_uris: 1 to 5 https, loopback http or app-scheme URIs without a fragment");
    const name = (typeof body.client_name === "string" ? body.client_name.trim() : "").slice(0, 60) || "MCP client";
    const scope = body.scope === undefined ? "read write" : typeof body.scope === "string" ? parseScope(body.scope) : null;
    if (!scope) return oauthError(c, 400, "invalid_client_metadata", "scope must be read, write, or read write");
    // Keep the signed ID stable for clients registered before scopes.
    const payload = b64(JSON.stringify({ n: name, r: redirects, ...(scope === "read" ? { s: scope } : {}) }));
    const id = `gsc_${payload}.${sign(payload)}`;
    cors(c);
    return c.json(
      { client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: redirects, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope },
      201,
    );
  });

  type Ask = { client: Client; redirect: string; state: string | undefined; challenge: string; scope: OAuthScope };
  const consentToken = (sid: string | null, ask: Ask) =>
    sign(JSON.stringify(["consent", sid, ask.client.id, ask.redirect, ask.state, ask.challenge, ask.scope]));
  /**
   * Checks an authorization request. Problems are shown to the user, never redirected: anyone can
   * register a client, so an error redirect would make gespann an open redirector (RFC 9700 4.11.2).
   */
  const parseAsk = (q: Record<string, string | undefined>): { page: string } | Ask => {
    const client = clientOf(q.client_id ?? "");
    if (!client) return { page: "This sign-in link comes from an unknown app. Add gespann to your agent again and retry." };
    const redirect = q.redirect_uri ?? (client.redirects.length === 1 ? client.redirects[0]! : "");
    if (!client.redirects.some((r) => redirectMatches(r, redirect))) return { page: "This sign-in link has a return address the app did not register." };
    if (q.response_type !== "code") return { page: `${client.name} asked for an unsupported response type (only response_type=code).` };
    if (!q.code_challenge || !CHALLENGE.test(q.code_challenge) || q.code_challenge_method !== "S256") return { page: `${client.name} did not send a PKCE S256 challenge, which gespann requires.` };
    if (!resourceOk(q.resource)) return { page: `${client.name} asked for access to ${q.resource ?? ""}; gespann can only grant ${resource}.` };
    // Clients can omit scope. Use their registered scope, which defaults to read and write.
    const scope = q.scope === undefined ? client.scope : parseScope(q.scope);
    if (!scope || (scope === "read write" && client.scope === "read")) return { page: `${client.name} asked for an unsupported scope. Use read, or register for read write to request write access.` };
    return { client, redirect, state: q.state, challenge: q.code_challenge, scope };
  };

  const page = (c: Context, status: 200 | 400, body: ReturnType<typeof html>, formTarget?: string) => {
    // A form's redirect counts against form-action: allow the client's return address too.
    let target = "";
    if (formTarget) {
      const u = new URL(formTarget);
      target = u.protocol === "http:" || u.protocol === "https:" ? ` ${u.origin}` : ` ${u.protocol}`;
    }
    c.header("Content-Security-Policy", `default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; img-src https://avatars.githubusercontent.com; form-action 'self'${target}; frame-ancestors 'none'; base-uri 'none'`);
    c.header("Cache-Control", "no-store");
    return c.html(
      html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>gespann · Agent access</title><style>
${raw(pageCss(d.fonts))}
body{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;font-size:15px}
main{width:100%;max-width:420px;border:1px solid var(--border);border-radius:12px;background:var(--card);padding:24px}
h1{font-size:18px;line-height:1.35;font-weight:600;margin:0 0 12px}p{margin:0 0 12px;color:var(--muted-foreground)}b{color:var(--foreground);font-weight:600}
ul{margin:0 0 16px;padding-left:18px;color:var(--muted-foreground)}code{font:13px ui-monospace,monospace;color:var(--foreground);word-break:break-all}
.row{display:flex;gap:8px;margin-top:20px}button{flex:1;font:inherit;font-weight:600;border-radius:8px;padding:10px 12px;cursor:pointer;border:1px solid var(--input);background:transparent;color:var(--foreground)}
button.go,a.go{background:var(--primary);color:var(--primary-foreground);border-color:var(--primary)}a.go{display:block;margin-top:20px;border:1px solid var(--primary);border-radius:8px;padding:10px 12px;text-align:center;text-decoration:none;font-weight:600}.who{display:flex;align-items:center;gap:8px;margin-bottom:16px;color:var(--muted-foreground);font-size:13px}.who img{width:20px;height:20px;border-radius:50%}
</style></head><body><main>${body}</main></body></html>`,
      status,
    );
  };

  app.get("/oauth/authorize", async (c) => {
    const ask = parseAsk(c.req.query());
    if ("page" in ask) return page(c, 400, html`<h1>Sign-in link not valid</h1><p>${ask.page}</p>`);
    const user = c.get("user");
    if (!user || await d.access(user) !== "ok") {
      // Back here after the GitHub sign-in, which also refreshes the repository list.
      setCookie(c, NEXT_COOKIE, c.req.url.slice(c.req.url.indexOf("/oauth/authorize")), { httpOnly: true, secure: base.startsWith("https://"), sameSite: "Lax", path: "/auth", maxAge: 600 });
      return c.redirect("/auth/github");
    }
    const q = c.req.query();
    const to = new URL(ask.redirect);
    const where = to.protocol === "http:" && LOOPBACK.has(to.hostname) ? "an app on this computer" : to.protocol === "https:" ? to.host : `the app behind ${to.protocol}//`;
    const hidden = (["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "resource", "scope"] as const).map((k) => (q[k] === undefined ? "" : html`<input type="hidden" name="${k}" value="${q[k]}">`));
    return page(
      c,
      200,
      html`<div class="who">${user.avatar ? html`<img src="${user.avatar}" alt="">` : ""}Signed in to gespann as <b>${user.login}</b></div>
<h1>Allow <b>${ask.client.name}</b> to use gespann for you?</h1>
<p><b>${ask.scope === "read write" ? "Read and write access" : "Read-only access"}</b></p>
<ul><li>Status, issues, review text, screenshots and recordings of runs</li>
${ask.scope === "read write" ? html`<li>Rerun a pull request, at most 3 times per commit</li><li>Set gespann up: add a repository you can access, start your tester&#39;s sign-in (you confirm it with a code), prepare a project and turn its PR testing on. Keys are never asked for.</li><li>It cannot turn testing off, cancel or approve anything</li>` : ""}
<li>Only the projects you can see</li></ul>
<p>After you allow it, your browser goes back to ${where}. You can revoke it under Settings → Agent access.</p>
<form method="post" action="/oauth/authorize">${hidden}<input type="hidden" name="csrf" value="${consentToken(c.get("session"), ask)}">
<div class="row"><button type="submit" name="decision" value="deny">Cancel</button><button class="go" type="submit" name="decision" value="allow">Allow</button></div></form>`,
      ask.redirect,
    );
  });

  const retryConsent = (c: Context) => page(c, 400, html`<h1>Please try again</h1><p>Your gespann sign-in changed. Start the connection from your agent again.</p>`);
  app.post("/oauth/authorize", async (c, next) => {
    if (!c.get("user") || !c.get("session")) return retryConsent(c);
    return next();
  }, oauthBody, async (c) => {
    const form = Object.fromEntries(Object.entries(await c.req.parseBody()).map(([k, v]) => [k, typeof v === "string" ? v : undefined]));
    const ask = parseAsk(form);
    if ("page" in ask) return page(c, 400, html`<h1>Sign-in link not valid</h1><p>${ask.page}</p>`);
    const user = c.get("user");
    const sid = c.get("session");
    if (!user || !sid || form.csrf !== consentToken(sid, ask) || await d.access(user) !== "ok") return retryConsent(c);
    const u = new URL(ask.redirect);
    if (ask.state) u.searchParams.set("state", ask.state);
    u.searchParams.set("iss", base);
    if (form.decision !== "allow") {
      // Not sent anywhere on its own: the return address belongs to an app nobody vouched for.
      u.searchParams.set("error", "access_denied");
      return page(c, 200, html`<h1>Cancelled</h1><p><b>${ask.client.name}</b> did not get access. It keeps waiting until you tell it.</p><a class="go" href="${u.toString()}">Tell ${ask.client.name}</a>`);
    }
    const code = randomBytes(32).toString("base64url");
    db.saveOAuthGrant(code, user.id, ask.client.id, ask.client.name, ask.redirect, ask.challenge, Date.now() + CODE_SECONDS * 1000, ask.scope);
    u.searchParams.set("code", code);
    return c.redirect(u.toString());
  });

  app.post("/oauth/token", oauthBody, async (c) => {
    const type = c.req.header("content-type") ?? "";
    const raw = type.includes("application/json") ? ((await c.req.json().catch(() => ({}))) as Record<string, unknown>) : await c.req.parseBody();
    const f = (k: string) => (typeof raw?.[k] === "string" ? (raw[k] as string) : "");
    const client = clientOf(f("client_id"));
    if (!client) return oauthError(c, 401, "invalid_client", "unknown client_id; register again");
    if (!resourceOk(f("resource") || undefined)) return oauthError(c, 400, "invalid_target", `the resource has to be ${resource}`);
    let issued: { access: string; refresh: string; scope: OAuthScope };
    const askedScope = f("scope");
    const requested = askedScope ? parseScope(askedScope) : undefined;
    if (requested === null) return oauthError(c, 400, "invalid_scope", "scope must be read, write, or read write");
    if (f("grant_type") === "authorization_code") {
      const verifier = f("code_verifier");
      const challenge = VERIFIER.test(verifier) ? b64(sha256(verifier)) : null;
      const owner = challenge ? db.oauthGrantUser(f("code"), client.id, challenge) : undefined;
      const allowed = owner && await d.access(owner) === "ok" ? owner.id : undefined;
      const result = db.exchangeOAuthGrant(f("code"), client.id, f("redirect_uri"), challenge, requested, allowed);
      if (result === "unknown") return oauthError(c, 400, "invalid_grant", "the code is unknown, used or expired");
      if (result === "redirect") return oauthError(c, 400, "invalid_grant", "redirect_uri differs from the authorization request");
      if (result === "verifier") return oauthError(c, 400, "invalid_grant", "code_verifier does not match the code_challenge");
      if (result === "scope") return oauthError(c, 400, "invalid_scope", "the scope differs from the authorization request");
      if (result === "access") return oauthError(c, 400, "invalid_grant", "Sign in again to confirm repository access.");
      issued = result;
    } else if (f("grant_type") === "refresh_token") {
      // Recheck stale grants before rotating. A transient outage leaves the token available for retry.
      const owner = db.oauthRefreshUser(f("refresh_token"), client.id);
      const access = owner ? await d.access(owner) : "relink";
      if (access === "failed") return oauthError(c, 503, "temporarily_unavailable", GRANT_CHECK_MESSAGE);
      const r = db.refreshOAuthToken(f("refresh_token"), client.id, () => access === "ok", requested);
      if (r === "scope") return oauthError(c, 400, "invalid_scope", "the scope exceeds the original grant; reconnect your agent to request write access");
      if (r === "unknown") return oauthError(c, 400, "invalid_grant", "the refresh token is unknown, revoked or expired; sign in again");
      if (r === "denied") return oauthError(c, 400, "invalid_grant", "sign in to gespann again to check repository access");
      issued = r;
    } else {
      return oauthError(c, 400, "unsupported_grant_type", "authorization_code or refresh_token");
    }
    cors(c);
    c.header("Cache-Control", "no-store");
    return c.json({ access_token: issued.access, token_type: "Bearer", expires_in: ACCESS_SECONDS, refresh_token: issued.refresh, scope: issued.scope });
  });
}

/** Where to go after the GitHub sign-in: back to a pending agent sign-in, if there is one. */
export function afterSignIn(c: Context): string | null {
  const next = getCookie(c, NEXT_COOKIE);
  if (!next) return null;
  deleteCookie(c, NEXT_COOKIE, { path: "/auth" });
  return next.startsWith("/oauth/authorize?") ? next : null;
}
