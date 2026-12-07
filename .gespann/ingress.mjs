import { once } from "node:events";
import { createServer, request } from "node:http";
import { closeSync, existsSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { startRedisDocker } from "./fixture-redis-docker.mjs";

const transport = resolve(process.env.GESPANN_WORK, "transport");
// Use relative socket paths so deeply nested sandbox roots fit the Unix socket limit.
process.chdir(transport);
if (process.env.ACCEPTANCE_REDIS === "1") await startRedisDocker(process.env.GESPANN_RUN);
const rustOnly = process.env.ACCEPTANCE_RUST_ONLY === "1";
const profiles = [{ name: "Default fixture", dir: "." }];
if (process.env.ACCEPTANCE_CAPTURE_PROFILES === "1") {
  profiles.push(
    { name: "Built-in SSH", dir: "ssh" },
    { name: "Built-in Docker", dir: "docker" },
  );
}
if (process.env.ACCEPTANCE_ROUTING_PROFILES === "1") {
  profiles.push(
    { name: "Module default + SSH override", dir: "module-ssh" },
    { name: "SSH override only", dir: "ssh-only" },
  );
}
if (process.env.ACCEPTANCE_REMOTE_PROFILE === "1") {
  profiles.push({ name: "HTTP sandbox service", dir: "remote" });
}
if (process.env.ACCEPTANCE_EXTERNAL_WORKER === "1") {
  profiles.push({ name: "External worker", dir: "external" });
}

const liteSupported = process.env.ACCEPTANCE_LITE === "1";
const lite = { name: "Lite", dir: "lite" };
if (liteSupported) profiles.push(lite);
let copyUrl;
let liteUrl;

const selectionCookie = "acceptance_profile";
const cookiePrefix = "acceptance_app_";
const profilePath = "/fixture/profiles";
function route(incoming, outgoing, fixedProfile) {
  const { pathname, searchParams } = new URL(incoming.url, "http://localhost");
  const cookies = incoming.headers.cookie?.split(/;\s*/) ?? [];
  const selected = cookies.find((cookie) => cookie.startsWith(`${selectionCookie}=`))?.split("=")[1];
  const profile = fixedProfile ?? profiles.find(({ dir }) => dir === selected) ?? profiles[0];
  if (fixedProfile && incoming.headers.host !== new URL(liteUrl).host) {
    outgoing.writeHead(403).end("The Lite fixture answers on its loopback address.");
    return;
  }
  if (pathname === "/fixture/projects-header-reference.png") {
    outgoing.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
    outgoing.end(readFileSync(join(process.env.GESPANN_PROJECT, "projects-header-reference.png")));
    return;
  }

  if (pathname === profilePath && !fixedProfile) {
    const next = profiles.find(({ dir }) => dir === searchParams.get("profile"));
    if (next) {
      outgoing.writeHead(303, {
        "Cache-Control": "no-store",
        "Set-Cookie": `${selectionCookie}=${next.dir}; Path=/; HttpOnly; SameSite=Lax`,
        Location: next === lite ? "/projects" : "/",
      }).end();
      return;
    }
    outgoing.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    outgoing.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Acceptance profiles</title>
      <main><h1>Acceptance profiles</h1><p>Active profile: ${profile.name}</p><ul>
      ${profiles.map(({ name, dir }) => `<li><a href="${profilePath}?profile=${dir}">${name}</a></li>`).join("")}
      </ul>
      ${liteSupported ? `<p>Token-free MCP endpoint: <code>${liteUrl}/mcp</code> · <a href="${liteUrl}/projects">Open the direct Lite site</a> (command-line clients use this dedicated loopback address).</p>
      <p>Demo Git repository: <code>/lite-repos/lite-demo</code>. Branch: <code>welcome</code>. Base: <code>main</code>.</p>` : ""}
      ${process.env.ACCEPTANCE_CAPTURE_PROFILES !== "1" ? "<p>Built-in screen recording is unavailable on this revision.</p>" : ""}
      ${process.env.ACCEPTANCE_ROUTING_PROFILES !== "1" ? "<p>Per-user sandbox providers are unavailable on this revision.</p>" : ""}
      ${process.env.ACCEPTANCE_REMOTE_PROFILE !== "1" ? "<p>The HTTP sandbox service is unavailable on this revision.</p>" : ""}
      ${!rustOnly && process.env.ACCEPTANCE_EXTERNAL_WORKER !== "1" ? "<p>The external worker is unavailable on this revision.</p>" : ""}
      </main></html>`);
    return;
  }

  if (pathname === "/fixture/mail") {
    const escape = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
    const dir = join(profile.dir, "mail");
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort().reverse() : [];
    const messages = files.map((f) => {
      const mail = JSON.parse(readFileSync(join(dir, f), "utf8"));
      // Nodemailer uses quoted-printable for bodies that need it.
      const decoded = mail.data.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      const urls = [...new Set(decoded.match(/https?:\/\/[^\s<>"']+/g) || [])];
      const links = urls.filter((url) => { try { return new URL(url).origin === `http://${incoming.headers.host}`; } catch { return false; } });
      return `<article><h2>Message</h2><p>${escape(mail.from)}<br>${escape(mail.to.join(", "))}</p>${links.map((url) => `<p><a href="${escape(url)}">${escape(url)}</a></p>`).join("")}<pre>${escape(decoded)}</pre></article>`;
    });
    outgoing.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    outgoing.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Fixture inbox</title><style>body{font:16px system-ui;max-width:70rem;margin:2rem auto;padding:0 1rem} pre{white-space:pre-wrap;overflow-wrap:anywhere} article{border-top:1px solid #aaa}</style><h1>Fixture inbox</h1><p>Profile: ${escape(profile.name)}. Reload to see new messages.</p>${messages.join("") || "<p>No messages received yet.</p>"}</html>`);
    return;
  }

  if (pathname === "/fixture/device") {
    const code = (searchParams.get("code") || "").toUpperCase();
    const state = join(profile.dir, "state");
    const pending = /^[A-F0-9]{4}-[A-F0-9]{4}$/.test(code) ? join(state, `device-${code}`) : null;
    let message = "Enter the code shown in Settings to approve the local fixture sign-in.";
    if (incoming.method === "POST") {
      if (pending && existsSync(pending)) {
        const agent = readFileSync(pending, "utf8");
        const fd = openSync(pending, "r+");
        try { writeSync(fd, "approved", 0); } finally { closeSync(fd); }
        message = `Approved fixture ${agent} sign-in. Return to Settings.`;
      } else message = "That code is invalid or expired.";
    }
    outgoing.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    outgoing.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Fixture device sign-in</title><main><h1>Fixture device sign-in</h1><p>${message}</p><form method="post" action="/fixture/device" onsubmit="this.action += '?code=' + encodeURIComponent(this.elements.code.value)"><label>Device code <input name="code" required autocomplete="off"></label><button>Approve</button></form></main></html>`);
    return;
  }

  if (profile === lite && pathname === "/fixture/restart") {
    outgoing.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    outgoing.end(`<!doctype html><meta charset="utf-8"><title>Lite acceptance profile</title><h1>Lite acceptance profile</h1>
      <p><a href="/projects">Open Lite Projects</a> · ${fixedProfile
        ? `<a href="${copyUrl}/fixture/profiles">Acceptance profiles</a>`
        : '<a href="/fixture/profiles?profile=.">Switch to the default fixture</a> · <a href="/fixture/profiles">Acceptance profiles</a>'}</p>`);
    return;
  }

  // Keep each app's sign-in cookies separate even though the profiles share one origin.
  const prefix = `${cookiePrefix}${profile.dir}_`;
  const headers = { ...incoming.headers };
  const appCookies = profile.dir === "."
    ? cookies.filter((cookie) => !cookie.startsWith(cookiePrefix) && !cookie.startsWith(`${selectionCookie}=`))
    : cookies.filter((cookie) => cookie.startsWith(prefix)).map((cookie) => cookie.slice(prefix.length));
  if (appCookies.length) headers.cookie = appCookies.join("; ");
  else delete headers.cookie;
  // Mirror requests arrive with the main ingress origin. Preserve Lite's origin check for other origins.
  if (profile === lite && headers.origin === copyUrl) headers.origin = liteUrl;
  const control = pathname === "/fixture/restart" || (profile !== lite && pathname === "/fixture/webhook-receiver");
  const socket = control ? "restart.sock" : "app.sock";
  const app = request({
    socketPath: `./${join(profile.dir, socket)}`,
    path: incoming.url,
    method: incoming.method,
    headers,
  }, (response) => {
    const headers = response.headers;
    if (profile.dir !== "." && headers["set-cookie"]) {
      headers["set-cookie"] = headers["set-cookie"].map((cookie) => prefix + cookie);
    }
    headers.vary = headers.vary ? `${headers.vary}, Cookie` : "Cookie";
    outgoing.writeHead(response.statusCode, headers);
    response.pipe(outgoing);
  });
  app.on("error", () => {
    if (!outgoing.headersSent) outgoing.writeHead(503);
    outgoing.end("The acceptance copy is starting.");
  });
  outgoing.on("close", () => app.destroy());
  incoming.pipe(app);
}

const server = createServer((incoming, outgoing) => route(incoming, outgoing));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw new Error("The ingress has no TCP port.");
copyUrl = `http://127.0.0.1:${address.port}`;
if (liteSupported) {
  const direct = createServer((incoming, outgoing) => route(incoming, outgoing, lite));
  direct.listen(0, "127.0.0.1");
  await once(direct, "listening");
  const address = direct.address();
  if (!address || typeof address === "string") throw new Error("Lite ingress has no TCP port.");
  liteUrl = `http://127.0.0.1:${address.port}`;
  writeFileSync("lite-url", liteUrl + "\n");
}
writeFileSync("url.tmp", copyUrl + "\n");
renameSync("url.tmp", "url");
writeFileSync("ready", "1\n");

process.on("SIGTERM", () => {
  rmSync("url", { force: true });
  rmSync("lite-url", { force: true });
  rmSync("ready", { force: true });
  process.exit(0);
});
