import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/**
 * `gespann lite start|stop|status|logs` (docs/lite.md): UI and orchestrator in one container on this
 * machine, sandboxes as sibling containers on the host's Docker. Every docker call gets an argument
 * list, never a shell line, and secrets go in by name (`-e NAME`), so their values stay off the
 * command line.
 */

export const CONTAINER = "gespann-lite";
export const IMAGE = "gespann-lite";
export const SANDBOX_IMAGE = "gespann-lite-sandbox";
export const VOLUME = "gespann-lite-data";
export const DEFAULT_SOURCE = "https://github.com/tobiasosDev/gespann-core.git#main";
export const DEFAULT_PORT = 3737;
/** Passed through only when the caller has them set: Codex against an own Responses API endpoint. */
export const PASS_THROUGH = ["CODEX_BASE_URL", "CODEX_API_KEY", "CODEX_MODEL", "GESPANN_REF"] as const;

export interface LiteOptions {
  /** A folder with a gespann-core checkout, or a git URL docker can build from (`<url>#<ref>`). */
  source: string;
  port: number;
  /** Repositories must live under it; mounted read-only at the same path. */
  root: string;
  /** Build the images even when they exist. */
  build: boolean;
}

/** Folders the container needs for itself: a root there would hide them. */
const RESERVED = ["/data", "/app", "/var/run"];

const isGitUrl = (s: string) => /^(https?:\/\/|git:\/\/|ssh:\/\/|git@)/.test(s);

/** Options from the command line, checked; throws with a message the user can act on. */
export function liteOptions(flags: Record<string, string | boolean>, cwd = process.cwd(), home = homedir()): LiteOptions {
  const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string).trim() : undefined);
  const rawPort = str("port") ?? String(DEFAULT_PORT);
  const port = Number(rawPort);
  if (!/^\d{1,5}$/.test(rawPort) || port < 1 || port > 65535) throw new Error(`--port ${rawPort}: a port number from 1 to 65535`);
  const root = resolve(cwd, str("root") ?? home).replace(/\/+$/, "") || "/";
  if (root === "/") throw new Error("--root /: give the folder your repositories live in (default: your home folder)");
  if (/[:,]/.test(root)) throw new Error(`--root ${root}: docker cannot mount a path with : or ,`);
  const clash = RESERVED.find((r) => root === r || root.startsWith(`${r}/`) || r.startsWith(`${root}/`));
  if (clash) throw new Error(`--root ${root}: overlaps ${clash}, which the gespann-lite container uses itself`);
  const rawSource = str("source") ?? DEFAULT_SOURCE;
  const source = isGitUrl(rawSource) ? rawSource : resolve(cwd, rawSource);
  return { source, port, root, build: flags.build === true };
}

/** `docker build` of one image from a checkout folder or a git URL (docker reads -f inside the URL's repository). */
export function buildArgs(source: string, image: string, dockerfile: string): string[] {
  const file = isGitUrl(source) ? dockerfile : join(source, dockerfile);
  return ["build", "-t", image, "-f", file, source];
}

/** Create a candidate without starting it or binding its port. */
export function createArgs(o: Pick<LiteOptions, "port" | "root">, sandboxImage: string, uiImage: string, startId: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const pass = PASS_THROUGH.filter((name) => env[name]?.trim()).flatMap((name) => ["-e", name]);
  return [
    "create",
    "--name",
    `${CONTAINER}-next`,
    "-p",
    `127.0.0.1:${o.port}:3000`,
    "-v",
    `${VOLUME}:/data`,
    "-v",
    "/var/run/docker.sock:/var/run/docker.sock",
    "-v",
    `${o.root}:${o.root}:ro`,
    "-e",
    `BASE_URL=http://localhost:${o.port}`,
    "-e",
    `LITE_ROOT=${o.root}`,
    "-e",
    `SANDBOX_IMAGE=${sandboxImage}`,
    "-e",
    `LITE_START_ID=${startId}`,
    ...pass,
    uiImage,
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

async function start(o: LiteOptions, say: (s: string) => void, run: Docker, probe: Probe): Promise<void> {
  must(run(["version", "--format", "{{.Server.Version}}"], quiet), "docker version: is Docker running?");
  if (!isGitUrl(o.source) && !existsSync(join(o.source, "lite", "Dockerfile"))) throw new Error(`--source ${o.source} has no lite/Dockerfile: give a gespann-core checkout or a git URL`);

  // Older images don't have the paired runner or the new readiness checks.
  const format = '{{index .Config.Labels "org.gespann.lite.build"}} {{.Id}}';
  const images = [[IMAGE, "lite/Dockerfile"], [SANDBOX_IMAGE, "lite/sandbox.Dockerfile"]] as const;
  const cached = (image: string) => run(["image", "inspect", "--format", format, image], quiet).stdout.trim().split(" ");
  let [uiBuild, ui] = cached(IMAGE);
  let [sandboxBuild, sandbox] = cached(SANDBOX_IMAGE);
  if (o.build || !uiBuild || uiBuild !== sandboxBuild || !ui || !sandbox) {
    const build = randomUUID();
    for (const [image, file] of images) {
      say(`building ${image} from ${o.source} (the first build takes several minutes)`);
      const args = buildArgs(o.source, image, file);
      if (image === SANDBOX_IMAGE) args.splice(1, 0, "--build-arg", `LITE_RUNNER_IMAGE=${IMAGE}`);
      args.splice(1, 0, "--label", `org.gespann.lite.build=${build}`);
      must(run(args, loud), `docker build of ${image}`);
    }
    [uiBuild, ui] = cached(IMAGE);
    [sandboxBuild, sandbox] = cached(SANDBOX_IMAGE);
    if (uiBuild !== build || sandboxBuild !== build || !ui || !sandbox) {
      throw new Error("the Lite images changed while building them; retry gespann lite start");
    }
  }

  // The port and SQLite volume cannot be shared while both instances run. Keep the old
  // container intact until the candidate is ready, so failure can restart the old one.
  const old = run(["container", "inspect", "--format", "{{.Id}} {{.State.Running}}", CONTAINER], quiet).stdout.trim();
  const [oldId, wasRunning] = old.split(" ");
  const startId = randomUUID();
  const next = must(run(createArgs(o, sandbox, ui, startId), quiet), `creating ${CONTAINER}`);
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  let stoppedOld = false;
  let renamedOld = false;
  try {
    if (oldId && wasRunning === "true") {
      say(`replacing the running ${CONTAINER} container`);
      must(run(["stop", oldId], quiet), `stopping the existing ${CONTAINER}`);
      stoppedOld = true;
    }
    must(run(["start", next], quiet), `starting ${CONTAINER}`);
    await waitReady(next, o.port, startId, run, probe, abort.signal);
    abort.signal.throwIfAborted();
    must(run(["update", "--restart=unless-stopped", next], quiet), `setting ${CONTAINER}'s restart policy`);
    if (oldId) {
      must(run(["rename", oldId, `${CONTAINER}-previous-${oldId.slice(0, 12)}`], quiet), `renaming the existing ${CONTAINER}`);
      renamedOld = true;
    }
    must(run(["rename", next, CONTAINER], quiet), `naming the new ${CONTAINER}`);
  } catch (e) {
    const rollback = [
      run(["rm", "-f", next], quiet),
      ...(oldId && renamedOld ? [run(["rename", oldId, CONTAINER], quiet)] : []),
      ...(oldId && stoppedOld ? [run(["start", oldId], quiet)] : []),
    ];
    const failed = rollback.filter((r) => r.status !== 0);
    if (failed.length) throw new Error(`${String(e)}\nCould not restore the previous start: ${failed.map((r) => r.stderr?.trim() || `docker exit ${r.status}`).join("; ")}`);
    throw e;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
  if (oldId) must(run(["rm", oldId], quiet), "removing the previous container");
  say(startedText(o.port, o.root));
}

/** Runs one `gespann lite` command. */
export function liteCommand(sub: string | undefined, flags: Record<string, string | boolean>, say: (s: string) => void, run: Docker = docker, probe: Probe = probePort): Promise<void> | void {
  switch (sub) {
    case "start":
      return start(liteOptions(flags), say, run, probe);
    case "stop": {
      if (run(["container", "inspect", CONTAINER], quiet).status !== 0) return say(`${CONTAINER} is not running`);
      must(run(["rm", "-f", CONTAINER], quiet), `docker rm ${CONTAINER}`);
      return say(`stopped ${CONTAINER}; its data (volume ${VOLUME}) and the sandboxes stay`);
    }
    case "status": {
      const r = run(["container", "inspect", "--format", "{{.State.Status}} since {{.State.StartedAt}}", CONTAINER], quiet);
      if (r.status !== 0) return say(`${CONTAINER} is not running; start it with gespann lite start`);
      const ports = run(["port", CONTAINER, "3000/tcp"], quiet).stdout.trim();
      return say(`${CONTAINER}: ${r.stdout.trim()}${ports ? `, on ${ports.split("\n")[0]}` : ""}`);
    }
    case "logs": {
      const tail = typeof flags.tail === "string" && /^\d+$/.test(flags.tail) ? flags.tail : "200";
      must(run(["logs", "--tail", tail, ...(flags.follow === true ? ["--follow"] : []), CONTAINER], loud), `docker logs ${CONTAINER}`);
      return;
    }
    default:
      throw new Error("usage: gespann lite start|stop|status|logs; see gespann help");
  }
}
