import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { availableParallelism } from "node:os";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

export const sessionSecret = "local-test-session-secret-not-a-credential";
export const workerBinary = process.env.TEST_ORCHESTRATOR;
export const root = new URL("../../", import.meta.url);

export const waitMs = 45_000;

/**
 * How many top-level tests of one suite run at once. node:test runs a file's top-level tests one after another;
 * each test here starts its own data directory, server, worker and fakes on port 0, so they can overlap. Scaled
 * to the cores, since cargo runs the five suites side by side and every test holds a few processes.
 */
export const concurrency = Math.max(2, Math.floor(availableParallelism() / 8));

export async function until(read, description, timeout = waitMs) {
  const deadline = performance.now() + timeout;
  for (;;) {
    const value = read();
    if (value) return value;
    assert.ok(performance.now() < deadline, `Timed out waiting for ${description}`);
    await delay(20);
  }
}

export function start(t, command, args, env, { pause = false, cwd = root } = {}) {
  // Pass only the fixture's settings. No inherited deployment config, model keys or proxies.
  const child = spawn(command, args, {
    cwd,
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, SESSION_SECRET: sessionSecret, TOKIO_WORKER_THREADS: "2", ...env },
    stdio: [pause ? "pipe" : "ignore", "pipe", "pipe"],
  });
  const lines = [];
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) => lines.push(line));
  }
  const exited = once(child, "close");
  async function stop(signal = "SIGKILL") {
    child.kill(signal);
    const fallback = setTimeout(() => child.kill("SIGKILL"), 5_000);
    try { return await exited; }
    finally { clearTimeout(fallback); }
  }
  t.after(async () => {
    await stop();
    if (t.error) t.diagnostic(lines.join("\n"));
  });
  const matching = (pattern) => lines.map((line) => line.match(pattern)).find(Boolean);
  return {
    stop, exited,
    unblock: () => child.stdin.end("\n"),
    async wait(pattern) {
      try {
        return await until(() => {
          const match = matching(pattern);
          assert.ok(match || child.exitCode === null && child.signalCode === null, `${command} exited before ${pattern}`);
          return match;
        }, pattern);
      } catch (error) {
        throw new Error(`${error.message}\n${lines.join("\n")}`, { cause: error });
      }
    },
    lines,
  };
}

/**
 * A free port for a process the test starts later on a fixed port. It comes from below every system's
 * ephemeral range (Linux 32768+, macOS 49152+): a port that was free and closed again in that range goes to
 * the next listener on port 0 or outgoing connection, and the suites here open many of those side by side.
 */
export async function fixedPort() {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const probe = createNetServer();
    const free = await new Promise((resolve) => {
      probe.once("error", () => resolve(false));
      probe.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (free) {
      await new Promise((resolve) => probe.close(resolve));
      return port;
    }
  }
}

export async function listen(t, handle) {
  const errors = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
      const answer = await handle(req.method, new URL(req.url, "http://127.0.0.1"), body, req.headers);
      const content = answer.body;
      res.writeHead(answer.status ?? 200, {
        "content-type": Buffer.isBuffer(content) ? "application/octet-stream" : "application/json",
        ...answer.headers,
      });
      res.end(Buffer.isBuffer(content) ? content : JSON.stringify(content));
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end("{}");
    }
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
    assert.deepEqual(errors, [], "unexpected fake API requests");
  });
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}
