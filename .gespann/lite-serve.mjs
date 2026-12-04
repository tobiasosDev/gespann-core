import { spawn } from "node:child_process";
import { chmodSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { setTimeout } from "node:timers/promises";
import { loadConfig } from "/app/dist/server/config.js";
import { Db } from "/app/dist/server/db.js";
import { seal } from "/app/dist/server/openrouter.js";

process.env.SESSION_SECRET = "gespann-acceptance-lite-fixture-session-secret";
const config = loadConfig();
const db = new Db(config.dbPath);
const user = db.liteUser();
const auth = process.env.CODEX_AUTH_JSON || JSON.stringify({
  fixture: true,
  last_refresh: new Date().toISOString(),
  tokens: { access_token: `fixture.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86400 })).toString("base64url")}.fixture`, refresh_token: "fixture-refresh-token", account_id: "fixture-account" },
});
db.setCodex(user.id, { codex_state: "connected", codex_auth: seal(config.sessionSecret, auth) });
await db.close();

const env = { ...process.env };
delete env.CODEX_AUTH_JSON;
const app = spawn(process.execPath, ["/app/dist/bin.js", "serve"], { env, stdio: "inherit" });
// The Lite launcher permits plain HTTP on loopback. Keep the web app in production mode.
const worker = spawn("gespann-orchestrator", [], { env: { ...env, NODE_ENV: "" }, stdio: "inherit" });
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  app.kill();
  worker.kill();
  Promise.all(children).then(() => process.exit(code));
}
const children = [app, worker].map((child) => new Promise((resolve) => {
  child.once("close", resolve);
  child.once("error", (error) => console.error(error));
}));
Promise.race(children).then(() => stop(1));
process.on("SIGTERM", () => stop(0));

const host = "127.0.0.1";
const health = [config.port, Number(process.env.HEALTH_PORT)].map((port) => `http://${host}:${port}/healthz`);
while (!stopping) {
  const ready = await Promise.all(health.map(async (url) => (await fetch(url).catch(() => null))?.ok));
  if (ready.every(Boolean)) break;
  await setTimeout(100);
}
if (!stopping) {
  const socket = "/transport/app.sock";
  rmSync(socket, { force: true });
  createServer((incoming, outgoing) => {
    const upstream = request({ host, port: config.port, path: incoming.url, method: incoming.method, headers: incoming.headers }, (response) => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    upstream.on("error", () => {
      if (!outgoing.headersSent) outgoing.writeHead(503);
      outgoing.end();
    });
    outgoing.on("close", () => upstream.destroy());
    incoming.pipe(upstream);
  }).listen(socket, () => chmodSync(socket, 0o666));
}
