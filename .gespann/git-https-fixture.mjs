import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";
import { checkoutTokens } from "./github-checkout-tokens.mjs";

const state = process.env.ACCEPTANCE_STATE_DIR ?? "/fixture-state";
const remotes = join(state, "remotes");
const checkout = checkoutTokens(state);
const tls = process.env.ACCEPTANCE_GIT_TLS_DIR ?? "/run/fixture-git";
const repoPath = /^\/(?:(?:acceptance-fixture\/(gespann-demo|extra-demo|queue-demo|guest-demo|redis-demo)|fixture-transferred\/(gespann-demo))|tobiasosDev\/(gespann-core))\.git\/(info\/refs|git-upload-pack)$/;

const server = createServer({
  key: readFileSync(join(tls, "key.pem")),
  cert: readFileSync(join(tls, "cert.pem")),
}, (request, response) => {
  const url = new URL(request.url, "https://github.com");
  const match = url.pathname.match(repoPath);
  const operation = match?.[4];
  const discovery = operation === "info/refs" && request.method === "GET" && url.searchParams.get("service") === "git-upload-pack";
  const upload = operation === "git-upload-pack" && request.method === "POST";
  if (!discovery && !upload) return response.writeHead(404).end();

  if (!match[3]) {
    const fullName = url.pathname.slice(1, url.pathname.indexOf(".git/"));
    const status = checkout.isPublic(fullName) ? 200 : checkout.gitStatus(request.headers.authorization, fullName);
    if (status === 401) return response.writeHead(401, { "WWW-Authenticate": 'Basic realm="GitHub"' }).end();
    if (status !== 200) return response.writeHead(status).end();
  }

  const root = match[3] ? process.env.ACCEPTANCE_GIT_PUBLIC_ROOT ?? "/opt/fixture" : remotes;
  const repo = `${match[1] ?? match[2] ?? match[3]}.git`;
  let identity;
  try {
    const { uid, gid } = statSync(join(root, repo));
    identity = process.getuid() === 0 ? { uid, gid } : {};
  } catch {
    return response.writeHead(404).end();
  }
  const git = spawn("git", ["http-backend"], {
    ...identity,
    env: {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: `/${repo}/${operation}`,
      REQUEST_METHOD: request.method,
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: request.headers["content-type"] ?? "",
      CONTENT_LENGTH: request.headers["content-length"] ?? "",
      HTTP_GIT_PROTOCOL: request.headers["git-protocol"] ?? "",
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  git.on("error", () => response.writeHead(502).end());
  git.stdin.on("error", () => {});
  response.once("close", () => git.kill());
  request.pipe(git.stdin);
  void (async () => {
    let headers = Buffer.alloc(0);
    for await (const chunk of git.stdout) {
      if (response.headersSent) {
        response.write(chunk);
        continue;
      }
      headers = Buffer.concat([headers, chunk]);
      const split = headers.indexOf("\r\n\r\n");
      if (split === -1) {
        if (headers.length > 8192) break;
        continue;
      }
      for (const line of headers.subarray(0, split).toString().split("\r\n")) {
        const colon = line.indexOf(":");
        if (colon === -1) continue;
        const name = line.slice(0, colon);
        const value = line.slice(colon + 1).trim();
        if (name === "Status") response.statusCode = Number.parseInt(value, 10);
        else response.setHeader(name, value);
      }
      response.write(headers.subarray(split + 4));
      headers = Buffer.alloc(0);
    }
    if (!response.headersSent) response.statusCode = 502;
    response.end();
  })().catch(() => response.destroy());
});
server.listen(Number(process.env.ACCEPTANCE_GIT_HTTPS_PORT ?? 443), "127.0.0.1");
await once(server, "listening");
