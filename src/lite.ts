import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/**
 * `gespann lite start|stop|status|logs` (docs/lite.md): UI, orchestrator and local sandboxes in one
 * container on this machine (`--network host`, no privileged sandbox container). Every docker call gets
 * an argument list, never a shell line, and secrets go in by name (`-e NAME`), so their values stay off
 * the command line.
 */

export const CONTAINER = "gespann-lite";
export const IMAGE = "gespann-lite";
export const VOLUME = "gespann-lite-data";
export const DEFAULT_SOURCE = "https://github.com/tobiasosDev/gespann-core.git#main";
export const DEFAULT_PORT = 3737;
const NEXT = `${CONTAINER}-next`;
const PREVIOUS_LABEL = "org.gespann.lite.previous";
const previousName = (id: string) => `${CONTAINER}-previous-${id.slice(0, 12)}`;
/**
 * Passed through by name only when set, including the opt-in tester model relay (docs/lite.md).
 */
export const PASS_THROUGH = ["CODEX_BASE_URL", "CODEX_API_KEY", "CODEX_MODEL", "GESPANN_REF", "MODEL_RELAY_PORT", "MODEL_RELAY_URL"] as const;

export interface LiteOptions {
  /** A folder with a gespann-core checkout, or a git URL docker can build from (`<url>#<ref>`). */
  source: string;
  port: number;
  /** Repositories must live under it; mounted read-only at the same path. */
  root: string;
  /** Where local sandbox directories live; mounted read-write at the same path. */
  sandboxes: string;
  /** Build the image even when it exists. */
  build: boolean;
}

/** Folders the container needs for itself: a mount there would hide them. */
const RESERVED = ["/data", "/app", "/var/run"];

const isGitUrl = (s: string) => /^(https?:\/\/|git:\/\/|ssh:\/\/|git@)/.test(s);

function checkMountPath(flag: string, value: string, rootError: string): void {
  if (value === "/") throw new Error(`${flag} /: ${rootError}`);
  if (/[:,]/.test(value)) throw new Error(`${flag} ${value}: docker cannot mount a path with : or ,`);
  const clash = RESERVED.find((r) => value === r || value.startsWith(`${r}/`) || r.startsWith(`${value}/`));
  if (clash) throw new Error(`${flag} ${value}: overlaps ${clash}, which the gespann-lite container uses itself`);
}

/** Options from the command line, checked; throws with a message the user can act on. */
export function liteOptions(flags: Record<string, string | boolean>, cwd = process.cwd(), home = homedir()): LiteOptions {
  const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string).trim() : undefined);
  const rawPort = str("port") ?? String(DEFAULT_PORT);
  const port = Number(rawPort);
  if (!/^\d{1,5}$/.test(rawPort) || port < 1 || port > 65534) throw new Error(`--port ${rawPort}: a port number from 1 to 65534 (port + 1 is used for health)`);
  const root = resolve(cwd, str("root") ?? home).replace(/\/+$/, "") || "/";
  checkMountPath("--root", root, "give the folder your repositories live in (default: your home folder)");
  const sandboxes = resolve(cwd, str("sandboxes") ?? join(home, ".gespann-lite", "sandboxes")).replace(/\/+$/, "") || "/";
  checkMountPath("--sandboxes", sandboxes, "give a folder for sandboxes (default: ~/.gespann-lite/sandboxes)");
  if (sandboxes === root || root.startsWith(`${sandboxes}/`)) {
    throw new Error(`--sandboxes ${sandboxes}: overlaps --root ${root}`);
  }
  const rawSource = str("source") ?? DEFAULT_SOURCE;
  const source = isGitUrl(rawSource) ? rawSource : resolve(cwd, rawSource);
  return { source, port, root, sandboxes, build: flags.build === true };
}

/** `docker build` of one image from a checkout folder or a git URL (docker reads -f inside the URL's repository). */
export function buildArgs(source: string, image: string, dockerfile: string): string[] {
  const file = isGitUrl(source) ? dockerfile : join(source, dockerfile);
  return ["build", "-t", image, "-f", file, source];
}

/** Create a candidate without starting it or binding its port. */
export function createArgs(o: Pick<LiteOptions, "port" | "root" | "sandboxes">, image: string, startId: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const pass = PASS_THROUGH.filter((name) => env[name]?.trim()).flatMap((name) => ["-e", name]);
  return [
    "create",
    "--name",
    NEXT,
    "--network",
    "host",
    "-v",
    `${VOLUME}:/data`,
    "-v",
    "/var/run/docker.sock:/var/run/docker.sock",
    "-v",
    `${o.root}:${o.root}:ro`,
    "-v",
    `${o.sandboxes}:${o.sandboxes}`,
    "-e",
    "BIND_HOST=127.0.0.1",
    "-e",
    `PORT=${o.port}`,
    "-e",
    `BASE_URL=http://localhost:${o.port}`,
    "-e",
    `UI_URL=http://127.0.0.1:${o.port}`,
    "-e",
    `HEALTH_PORT=${o.port + 1}`,
    "-e",
    `LITE_ROOT=${o.root}`,
    "-e",
    `SANDBOX_ROOT=${o.sandboxes}`,
    "-e",
    `LITE_START_ID=${startId}`,
    ...pass,
    image,
  ];
}

/** What to tell the user once it runs: the MCP lines for Claude Code and Codex, and the UI. */
export function startedText(port: number, root: string, env: NodeJS.ProcessEnv = process.env): string {
  const url = `http://localhost:${port}`;
  const model = env.CODEX_BASE_URL?.trim()
    ? `Codex runs against CODEX_BASE_URL${env.CODEX_MODEL?.trim() ? ` (model ${env.CODEX_MODEL.trim()})` : ""}.`
    : `Connect your ChatGPT plan once: ${url}/settings`;
  return [
    `gespann lite runs: ${url}`,
    "",
    "Add it to your coding agent:",
    `  claude mcp add --transport http gespann ${url}/mcp`,
    `  codex mcp add gespann --url ${url}/mcp`,
    "",
    model,
    `Repositories under ${root} can be tested: the agent calls the MCP tool verify.`,
  ].join("\n");
}

export type Docker = (args: string[], opts?: SpawnSyncOptions) => { status: number | null; stdout: string; stderr?: string };

const docker: Docker = (args, opts = {}) => {
  const r = spawnSync("docker", args, { encoding: "utf8", ...opts });
  if (r.error) throw new Error(`docker could not be started (${r.error.message}); gespann lite needs Docker`);
  return { status: r.status, stdout: typeof r.stdout === "string" ? r.stdout : "", stderr: typeof r.stderr === "string" ? r.stderr : "" };
};

const quiet = { stdio: ["ignore", "pipe", "pipe"] } as SpawnSyncOptions;
const loud = { stdio: "inherit" } as SpawnSyncOptions;

function must(r: ReturnType<Docker>, what: string): string {
  if (r.status !== 0) throw new Error(`${what} failed (docker exit ${r.status ?? "signal"})${r.stderr?.trim() ? `: ${r.stderr.trim()}` : ""}`);
  return r.stdout.trim();
}

type Probe = (port: number, startId: string) => Promise<boolean>;

const probePort: Probe = async (port, startId) => {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(2_000), redirect: "error" });
    return r.ok && (await r.json() as { startId?: string }).startId === startId;
  } catch {
    return false;
  }
};

async function waitReady(id: string, port: number, startId: string, run: Docker, probe: Probe, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + 60_000;
  let status: string;
  do {
    status = must(run(["inspect", "--format", "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}", id], quiet), "checking gespann lite");
    if (status === "running healthy") {
      // Some Docker Desktop runtimes can bind a port in their VM that is already occupied on the host.
      for (let attempt = 0; attempt < 3; attempt++) {
        signal.throwIfAborted();
        if (await probe(port, startId)) return;
        await delay(500, undefined, { signal });
      }
      throw new Error(`gespann lite is healthy inside Docker but the new UI did not answer on 127.0.0.1:${port}; check the port or try --port <free port>`);
    }
    if (status !== "running starting") break;
    await delay(500, undefined, { signal });
  } while (Date.now() < deadline);
  const logs = run(["logs", "--tail", "30", id], quiet);
  const detail = [logs.stdout.trim(), logs.stderr?.trim()].filter(Boolean).join("\n");
  throw new Error(`gespann lite did not become ready (${status}). The UI and orchestrator must both start.${detail ? `\n${detail}` : ""}`);
}

// Lite uses the local Docker engine. A loopback UDP bind serializes its launchers across users
// and working directories, and the OS releases it on exit, including SIGKILL or a reboot.
async function withLock<T>(port: number, action: () => Promise<T> | T): Promise<T> {
  const socket = createSocket("udp4");
  try {
    await new Promise<void>((ready, reject) => {
      socket.once("error", reject);
      socket.bind(port, "127.0.0.1", ready);
    });
    return await action();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EADDRINUSE") {
      throw new Error(`another Lite command is running or UDP port ${port} is in use; free the port or wait, then try again`);
    }
    throw e;
  } finally {
    await new Promise<void>((closed) => socket.close(closed));
  }
}

interface LiteContainer {
  id: string;
  name: string;
  state: string;
  previous?: string;
}

function containers(run: Docker): LiteContainer[] {
  const rows = must(run([
    "container", "ls", "--all", "--no-trunc",
    "--filter", `name=^/${CONTAINER}(-next|-previous-[a-f0-9]{12})?$`,
    "--format", `{{.ID}} {{.Names}} {{.State}} {{.Label "${PREVIOUS_LABEL}"}}`,
  ], quiet), "listing Lite containers");
  if (!rows) return [];
  return rows.split("\n").map((row) => {
    const [id, name, state, previous] = row.trim().split(" ");
    return { id: id!, name: name!, state: state!, previous };
  }).filter(({ id, name }) => name === CONTAINER || name === NEXT || name === previousName(id));
}

function active(c: LiteContainer): boolean {
  return ["running", "restarting", "paused"].includes(c.state);
}

function reconcile(run: Docker): LiteContainer | undefined {
  const all = containers(run);
  const current = all.find(({ name }) => name === CONTAINER);
  const next = all.find(({ name }) => name === NEXT);
  const backups = all.filter(({ name }) => name !== CONTAINER && name !== NEXT);
  if (current && !next) {
    // Promotion is the commit point. Previous containers left after it are only cleanup.
    for (const { id } of backups) must(run(["rm", id], quiet), "removing the previous Lite container");
    return current;
  }
  // Older launchers left the same names without the label. Restore the old instance if it exists.
  const [previousId, wasRunning] = next?.previous?.split(":") ?? [];
  const old = previousId ? all.find(({ id }) => id === previousId) : (current ?? backups[0]);
  if (next) must(run(["stop", next.id], quiet), "stopping the interrupted Lite replacement");
  if (old) {
    if (old.name !== CONTAINER) must(run(["rename", old.id, CONTAINER], quiet), "restoring the previous Lite container name");
    if (wasRunning !== "false" && (next || backups.length > 0) && !active(old)) {
      must(run(["start", old.id], quiet), "restarting the previous Lite container");
      old.state = "running";
    }
  }
  // Keep the label available until restoration is complete, so recovery itself can be interrupted.
  if (next) must(run(["rm", next.id], quiet), "removing the interrupted Lite replacement");
  return old;
}

async function start(o: LiteOptions, say: (s: string) => void, run: Docker, probe: Probe): Promise<void> {
  must(run(["version", "--format", "{{.Server.Version}}"], quiet), "docker version: is Docker running?");
  if (!isGitUrl(o.source) && !existsSync(join(o.source, "lite", "Dockerfile"))) throw new Error(`--source ${o.source} has no lite/Dockerfile: give a gespann-core checkout or a git URL`);

  const old = reconcile(run);

  const inspectImage = () => {
    const r = run(["image", "inspect", "--format", "{{.Id}}", IMAGE], quiet);
    return r.status === 0 ? r.stdout.trim() : "";
  };
  let image = inspectImage();
  if (o.build || !image) {
    say(`building ${IMAGE} from ${o.source} (the first build takes several minutes)`);
    must(run(buildArgs(o.source, IMAGE, "lite/Dockerfile"), loud), `docker build of ${IMAGE}`);
    image = inspectImage();
    if (!image) {
      throw new Error(`the Lite image ${IMAGE} was not found after building it; retry gespann lite start`);
    }
  }

  mkdirSync(o.sandboxes, { recursive: true });

  // The port and SQLite volume cannot be shared while both instances run. Keep the old
  // container intact until the candidate is ready, so failure can restart the old one.
  const startId = randomUUID();
  const create = createArgs(o, image, startId);
  create.splice(1, 0, "--label", `${PREVIOUS_LABEL}=${old ? `${old.id}:${active(old)}` : "none"}`);
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const next = must(run(create, quiet), `creating ${CONTAINER}`);
    if (old && active(old)) {
      say(`replacing the running ${CONTAINER} container`);
      must(run(["stop", old.id], quiet), `stopping the existing ${CONTAINER}`);
    }
    must(run(["start", next], quiet), `starting ${CONTAINER}`);
    await waitReady(next, o.port, startId, run, probe, abort.signal);
    abort.signal.throwIfAborted();
    must(run(["update", "--restart=unless-stopped", next], quiet), `setting ${CONTAINER}'s restart policy`);
    if (old) must(run(["rename", old.id, previousName(old.id)], quiet), `renaming the existing ${CONTAINER}`);
    must(run(["rename", next, CONTAINER], quiet), `naming the new ${CONTAINER}`);
  } catch (e) {
    try {
      reconcile(run);
    } catch (recoveryError) {
      throw new Error(`${String(e)}\nCould not recover the previous start: ${String(recoveryError)}. Retry with gespann lite start.`);
    }
    throw e;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
  if (old) must(run(["rm", old.id], quiet), "removing the previous container");
  say(startedText(o.port, o.root));
}

const liteUsage = {
  start: "gespann lite start [--port 3737] [--root <folder>] [--sandboxes <folder>] [--source <checkout or Git URL>] [--build]",
  stop: "gespann lite stop",
  status: "gespann lite status",
  logs: "gespann lite logs [--tail 200] [--follow]",
};

const liteFlags = {
  start: { port: "string", root: "string", sandboxes: "string", source: "string", build: "boolean" },
  stop: {},
  status: {},
  logs: { tail: "string", follow: "boolean" },
};

export function liteHelp(sub?: string): string {
  if (sub === undefined) return Object.values(liteUsage).join("\n");
  if (!Object.hasOwn(liteUsage, sub)) throw new Error("usage: gespann lite start|stop|status|logs; see gespann lite --help");
  return liteUsage[sub as keyof typeof liteUsage];
}

/** Runs one `gespann lite` command. */
export function liteCommand(sub: string | undefined, flags: Record<string, string | boolean>, say: (s: string) => void, run: Docker = docker, probe: Probe = probePort, lockPort = DEFAULT_PORT): Promise<void> | void {
  const usage = liteHelp(sub);
  const options: Record<string, string> = liteFlags[sub as keyof typeof liteFlags] ?? {};
  for (const [key, value] of Object.entries(flags)) {
    if (!Object.hasOwn(options, key)) throw new Error(`unknown option --${key}. Usage: ${usage}`);
    if (options[key] === "string" && (typeof value !== "string" || !value.trim())) throw new Error(`--${key} requires a value. Usage: ${usage}`);
    if (options[key] === "boolean" && value !== true) throw new Error(`--${key} does not take a value. Usage: ${usage}`);
  }
  switch (sub) {
    case "start":
      return withLock(lockPort, () => start(liteOptions(flags), say, run, probe));
    case "stop":
      return withLock(lockPort, () => {
        const all = containers(run);
        if (!all.length) return say(`${CONTAINER} is not running`);
        for (const { id } of all) must(run(["rm", "-f", id], quiet), `stopping ${CONTAINER}`);
        say(`stopped ${CONTAINER}; its data (volume ${VOLUME}) and the sandboxes stay`);
      });
    case "status": {
      const all = containers(run);
      const current = all.find(({ name }) => name === CONTAINER);
      if (all.some(({ name }) => name === NEXT) || (!current && all.length)) {
        return say(`${CONTAINER}: unfinished start; run gespann lite start to recover or gespann lite stop to remove it`);
      }
      if (!current) return say(`${CONTAINER} is not running; start it with gespann lite start`);
      const state = must(run(["container", "inspect", "--format", "{{.State.Status}} since {{.State.StartedAt}}", current.id], quiet), "checking Lite status");
      const env = run(["container", "inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", current.id], quiet).stdout;
      const port = /^PORT=(\d+)$/m.exec(env)?.[1];
      const where = port ? `127.0.0.1:${port}` : run(["port", current.id, "3000/tcp"], quiet).stdout.trim().split("\n")[0];
      return say(`${CONTAINER}: ${state}${where ? `, on ${where}` : ""}`);
    }
    case "logs": {
      const tail = String(flags.tail ?? "200");
      if (!/^\d+$/.test(tail)) throw new Error("--tail requires a non-negative integer");
      must(run(["logs", "--tail", tail, ...(flags.follow === true ? ["--follow"] : []), CONTAINER], loud), `docker logs ${CONTAINER}`);
      return;
    }
    default:
      throw new Error("usage: gespann lite start|stop|status|logs; see gespann help");
  }
}
