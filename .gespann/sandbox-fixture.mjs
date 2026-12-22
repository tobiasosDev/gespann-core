import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { json } from "node:stream/consumers";
import { fixtureCheckoutCommand, gitEnv } from "./fixture-git.mjs";

const home = "/fixture-home";
const maxOutputBytes = 64 * 1024;

// The HTTP client sees one absolute home in /info. Each fixture sandbox gets a
// separate backing directory inside the network-isolated profile container.
function startCommand(sandbox, command, kind) {
  const cwd = sandbox.directory;
  const prefix = join(cwd, ".npm-global");
  const child = spawn("bash", ["-c", backingPaths(process.env.ACCEPTANCE_REMOTE_KIND === "fixture-http" ? command : fixtureCheckoutCommand(command), sandbox)], {
    cwd,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      HOME: cwd,
      CODEX_HOME: join(cwd, ".codex"),
      PATH: `${prefix}/bin:${process.env.PATH}`,
      NPM_CONFIG_PREFIX: prefix,
      NPM_CONFIG_CACHE: "/opt/fixture/npm-cache",
      NPM_CONFIG_OFFLINE: "true",
      GIT_CONFIG_GLOBAL: gitEnv.GIT_CONFIG_GLOBAL,
      GESPANN_FIXTURE_GIT_CONFIG: gitEnv.GIT_CONFIG_GLOBAL,
      GIT_CONFIG_NOSYSTEM: gitEnv.GIT_CONFIG_NOSYSTEM,
      GIT_ALLOW_PROTOCOL: gitEnv.GIT_ALLOW_PROTOCOL,
      GIT_TERMINAL_PROMPT: gitEnv.GIT_TERMINAL_PROMPT,
      ACCEPTANCE_STATE_DIR: process.env.ACCEPTANCE_STATE_DIR,
      ACCEPTANCE_DATA_REPAIR: process.env.ACCEPTANCE_DATA_REPAIR,
      ACCEPTANCE_REPAIR_RETEST: process.env.ACCEPTANCE_REPAIR_RETEST,
      ACCEPTANCE_DEFERRED_REPAIR: process.env.ACCEPTANCE_DEFERRED_REPAIR,
      ACCEPTANCE_SANDBOX_KIND: kind,
      ACCEPTANCE_SCREENSHOT_GALLERY: process.env.ACCEPTANCE_SCREENSHOT_GALLERY,
      ACCEPTANCE_PRE_EXISTING: process.env.ACCEPTANCE_PRE_EXISTING,
    },
  });
  const task = { child, running: true, exitCode: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  for (const stream of ["stdout", "stderr"]) {
    child[stream].on("data", (chunk) => {
      task[stream] = Buffer.concat([task[stream], chunk]).subarray(-maxOutputBytes);
    });
  }
  task.done = new Promise((done) => {
    child.once("error", (error) => {
      task.stderr = Buffer.from(error.message);
    });
    child.once("close", (code) => {
      task.running = false;
      task.exitCode = code;
      done();
    });
  });
  return task;
}

function kill(task) {
  if (!task.running || !task.child.pid) return;
  try {
    process.kill(-task.child.pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

function output(task, bytes = maxOutputBytes) {
  const tail = (buffer) => buffer.subarray(Math.max(0, buffer.length - bytes)).toString("utf8");
  return { exitCode: task.exitCode, stdout: tail(task.stdout), stderr: tail(task.stderr) };
}

function backingPaths(text, sandbox) {
  return text.replaceAll(home + "/", sandbox.directory + "/");
}

function sandboxFile(sandbox, path) {
  if (typeof path !== "string" || !path.startsWith(home + "/")) return null;
  const file = resolve(sandbox.directory, path.slice(home.length + 1));
  return file.startsWith(sandbox.directory + "/") ? file : null;
}

export async function startSandboxFixture(mac = false) {
  const url = new URL(mac ? process.env.MACOS_SANDBOX_REMOTE_URL : process.env.SANDBOX_REMOTE_URL);
  const token = mac ? process.env.MACOS_SANDBOX_REMOTE_TOKEN : process.env.SANDBOX_REMOTE_TOKEN;
  const kind = mac ? "fixture-macos" : process.env.ACCEPTANCE_REMOTE_KIND;
  const maxJobs = mac ? 1 : Number(process.env.ACCEPTANCE_REMOTE_JOBS);
  const root = mac ? "/tmp/gespann" : await mkdtemp(join(tmpdir(), "acceptance-sandboxes-"));
  if (mac) {
    const drive = join(process.env.ACCEPTANCE_STATE_DIR, "mac-drive");
    await mkdir(drive, { recursive: true });
    // A restarted copy still has the link of its first start.
    await rm(root, { force: true });
    await symlink(drive, root);
  }
  const sandboxes = new Map();
  let nextPid = 0;
  let cleanupArmed = false;
  let pausedCleanup;

  const server = createServer(async (request, response) => {
    const reply = (status, value) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    const missing = () => reply(404, { error: "Fixture sandbox or file not found" });
    if (request.headers.authorization !== `Bearer ${token}`) return reply(401, { error: "Invalid fixture token" });

    const { pathname, searchParams } = new URL(request.url, url);
    const { method } = request;
    try {
      if (method === "GET" && pathname === "/info") return reply(200, { kind, home, maxJobs, pollSeconds: 1 });
      if (method === "POST" && pathname === "/sandboxes") {
        await json(request);
        // npm redacts UUIDs in the output of `npm prefix -g`.
        const directory = await mkdtemp(join(root, "box-"));
        const id = basename(directory);
        sandboxes.set(id, { directory, running: false, tasks: new Map() });
        return reply(201, { id });
      }

      const route = pathname.match(/^\/sandboxes\/([^/]+)(?:\/([^/]+))?(?:\/(\d+))?$/);
      if (!route) return missing();
      const [, id, operation, pid] = route;
      const sandbox = sandboxes.get(id);
      if (!sandbox) return missing();

      switch (`${method} ${operation ?? ""}`) {
        case "GET ":
          return reply(200, { state: sandbox.running ? "running" : "stopped" });
        case "POST running":
          sandbox.running = true;
          return reply(200, {});
        case "POST keep-alive":
          return reply(200, {});
        case "POST stop":
        case "DELETE ":
          sandbox.running = false;
          for (const task of sandbox.tasks.values()) kill(task);
          if (method === "DELETE") {
            sandboxes.delete(id);
            await rm(sandbox.directory, { recursive: true, force: true });
          }
          return reply(200, {});
        case "POST exec":
        case "POST processes": {
          const { command, timeoutSeconds } = /** @type {{command?: unknown, timeoutSeconds?: unknown}} */ (await json(request));
          if (typeof command !== "string" || !sandbox.running) return reply(400, { error: "Expected a command in a running fixture sandbox" });
          // Hold only the worker's proof removal. Status, downloads and other sandboxes keep responding.
          if (cleanupArmed && operation === "exec" && command.includes('rm -rf -- "$d/out"')) {
            cleanupArmed = false;
            pausedCleanup = new AbortController();
            const release = () => pausedCleanup.abort();
            response.once("close", release);
            await once(AbortSignal.any([pausedCleanup.signal, AbortSignal.timeout(90_000)]), "abort");
            response.off("close", release);
            pausedCleanup = undefined;
            if (response.destroyed) return;
            if (!sandbox.running) return missing();
          }
          const task = startCommand(sandbox, command, kind);
          const handle = ++nextPid;
          sandbox.tasks.set(handle, task);
          if (operation === "processes") return reply(202, { pid: handle });
          let timedOut = false;
          const timer = setTimeout(() => {
            timedOut = true;
            kill(task);
          }, (typeof timeoutSeconds === "number" ? timeoutSeconds : 60) * 1000);
          try {
            await task.done;
          } finally {
            clearTimeout(timer);
            sandbox.tasks.delete(handle);
          }
          return reply(200, { ...output(task), timedOut });
        }
        case "GET processes": {
          const task = sandbox.tasks.get(Number(pid));
          if (!task) return reply(200, { state: "lost", exitCode: null, stdout: "", stderr: "" });
          const bytes = Number(searchParams.get("tailBytes") ?? maxOutputBytes);
          return reply(200, { state: task.running ? "running" : "exited", ...output(task, bytes) });
        }
        case "DELETE processes": {
          const task = sandbox.tasks.get(Number(pid));
          if (!task) return missing();
          kill(task);
          return reply(200, {});
        }
        case "GET file":
        case "GET download": {
          const file = sandboxFile(sandbox, searchParams.get("path"));
          if (!file) return missing();
          const contents = await readFile(file);
          if (operation === "file") return reply(200, { content: contents.toString("utf8") });
          return response.writeHead(200, { "Content-Type": "application/octet-stream" }).end(contents);
        }
        case "PUT file": {
          const { path, base64 } = /** @type {{path?: unknown, base64?: unknown}} */ (await json(request));
          if (typeof path !== "string" || typeof base64 !== "string") return reply(400, { error: "Invalid fixture file" });
          const file = sandboxFile(sandbox, path);
          if (!file) return reply(400, { error: "Invalid fixture file" });
          await mkdir(dirname(file), { recursive: true });
          const contents = Buffer.from(base64, "base64");
          // The production CLI also opens paths passed inside its prompt inputs.
          await writeFile(file, path.endsWith(".input.json") ? backingPaths(contents.toString("utf8"), sandbox) : contents, { mode: 0o600 });
          return reply(200, {});
        }
        case "POST recording":
          return reply(409, { error: "The HTTP fixture uses headless Chromium screenshots" });
        case "DELETE recording":
          return reply(200, {});
        default:
          return missing();
      }
    } catch (error) {
      if (error.code === "ENOENT") return missing();
      console.error(`HTTP sandbox fixture ${method} ${pathname}:`, error);
      return reply(500, { error: "Fixture sandbox operation failed" });
    }
  });
  server.listen(Number(url.port), "127.0.0.1");
  await once(server, "listening");
  return {
    get state() { return pausedCleanup ? "paused" : cleanupArmed ? "armed" : "off"; },
    arm() { if (!pausedCleanup) cleanupArmed = true; },
    release() { cleanupArmed = false; pausedCleanup?.abort(); },
  };
}
