#!/usr/bin/env node
import { execFile } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync } from "node:fs";
import { createServer, request } from "node:http";

const redisImage = "redis:7-alpine";
const namePattern = /^gespann-[a-f0-9]{12}-redis$/;

// The runner uses Docker from inside an SSH host with its own network namespace.
// Expose only the Redis kit's operations. No Docker socket, arbitrary images, or
// caller-provided options reach the SSH host.
export async function startRedisDocker(run) {
  if (!/^[a-f0-9]{12}$/.test(run)) throw new Error("Expected the outer fixture run ID");
  const label = `gespann.acceptance.run=${run}`;
  const host = `gespann-acceptance-${run}-host`;
  const ports = new Map();
  let nextPort = 20000;
  const socketPath = "state/redis-docker.sock";
  mkdirSync("state", { recursive: true });

  const server = createServer((req, res) => {
    const finish = (status, stdout = "", stderr = "") => {
      res.writeHead(200).end(JSON.stringify({ status, stdout, stderr }));
    };
    const url = new URL(req.url, "http://localhost");
    const [, operation, name] = url.pathname.split("/");
    if (req.method !== "POST" || url.pathname !== `/${operation}/${name}` || !namePattern.test(name)) {
      return finish(1, "", "Invalid fixture Docker request");
    }
    const container = `gespann-acceptance-${run}-${name}`;
    const port = ports.get(name);
    let args;
    switch (operation) {
      case "run": {
        if (port) return finish(1, "", "The fixture Redis container is already starting or running");
        if (nextPort === 32768) return finish(1, "", "The fixture ran out of Redis ports");
        const assigned = nextPort++;
        ports.set(name, assigned);
        args = ["run", "--rm", "--pull=never", "--name", container, "--label", label,
          "--network", `container:${host}`, redisImage, "redis-server", "--bind", "127.0.0.1",
          "--port", String(assigned), "--save", "", "--appendonly", "no"];
        break;
      }
      case "port":
        return port ? finish(0, `127.0.0.1:${port}\n`) : finish(1);
      case "exec":
        args = ["exec", container, "redis-cli", "-p", String(port), "ping"];
        if (!port) return finish(1);
        break;
      case "rm":
        args = ["rm", "-f", "-v", container];
        break;
      case "ps":
        args = ["ps", "-aq", "--filter", `label=${label}`, "--filter", `name=^${container}$`];
        break;
      default:
        return finish(1, "", "Unsupported fixture Docker operation");
    }
    execFile("docker", args, { timeout: operation === "run" ? 0 : 15_000 }, (error, stdout, stderr) => {
      if (operation === "run") ports.delete(name);
      finish(error ? Number(error.code) || 1 : 0, stdout, stderr);
    });
  });
  server.listen(socketPath);
  await once(server, "listening");
  // The sandbox user and the outer runner have different UIDs.
  chmodSync(socketPath, 0o666);
  return server;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [operation, ...rest] = args;
  const names = {
    run: rest[2],
    port: rest[0],
    exec: rest[0],
    rm: rest[2],
    ps: rest[2]?.match(/^name=\^(gespann-[a-f0-9]{12}-redis)\$$/)?.[1],
  };
  const name = names[operation];
  const supported = {
    run: ["--rm", "--name", name, "-p", "127.0.0.1::6379", redisImage],
    port: [name, "6379/tcp"],
    exec: [name, "redis-cli", "ping"],
    rm: ["-f", "-v", name],
    ps: ["-aq", "--filter", `name=^${name}$`],
  }[operation];
  if (!namePattern.test(name) || JSON.stringify(rest) !== JSON.stringify(supported)) {
    console.error("Only the fixture Redis building block can use Docker here");
    process.exit(1);
  }
  const connection = request({
    socketPath: "/fixture-state/redis-docker.sock",
    path: `/${operation}/${name}`,
    method: "POST",
  }, async (response) => {
    response.setEncoding("utf8");
    let body = "";
    for await (const chunk of response) body += chunk;
    const { status, stdout, stderr } = JSON.parse(body);
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    process.exitCode = status;
  });
  connection.once("error", (error) => {
    console.error(`Fixture Redis Docker connection failed: ${error.message}`);
    process.exitCode = 1;
  });
  connection.end();
}
