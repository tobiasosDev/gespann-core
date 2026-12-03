import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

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
export const PASS_THROUGH = ["CODEX_BASE_URL", "CODEX_API_KEY", "CODEX_MODEL"] as const;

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

/** `docker run` of the lite container. Only names of the pass-through variables, so docker takes their values from this process. */
export function runArgs(o: Pick<LiteOptions, "port" | "root">, env: NodeJS.ProcessEnv = process.env): string[] {
  const pass = PASS_THROUGH.filter((name) => env[name]?.trim()).flatMap((name) => ["-e", name]);
  return [
    "run",
    "-d",
    "--name",
    CONTAINER,
    "--restart",
    "unless-stopped",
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
    ...pass,
    IMAGE,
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

export type Docker = (args: string[], opts?: SpawnSyncOptions) => { status: number | null; stdout: string };

const docker: Docker = (args, opts = {}) => {
  const r = spawnSync("docker", args, { encoding: "utf8", ...opts });
  if (r.error) throw new Error(`docker could not be started (${r.error.message}); gespann lite needs Docker`);
  return { status: r.status, stdout: typeof r.stdout === "string" ? r.stdout : "" };
};

const quiet = { stdio: ["ignore", "pipe", "ignore"] } as SpawnSyncOptions;
const loud = { stdio: "inherit" } as SpawnSyncOptions;

function must(r: { status: number | null }, what: string): void {
  if (r.status !== 0) throw new Error(`${what} failed (docker exit ${r.status ?? "signal"})`);
}

function start(o: LiteOptions, say: (s: string) => void, run: Docker): void {
  must(run(["version", "--format", "{{.Server.Version}}"], quiet), "docker version: is Docker running?");
  if (!isGitUrl(o.source) && !existsSync(join(o.source, "lite", "Dockerfile"))) throw new Error(`--source ${o.source} has no lite/Dockerfile: give a gespann-core checkout or a git URL`);
  for (const [image, file] of [
    [IMAGE, "lite/Dockerfile"],
    [SANDBOX_IMAGE, "lite/sandbox.Dockerfile"],
  ] as const) {
    if (!o.build && run(["image", "inspect", image], quiet).status === 0) continue;
    say(`building ${image} from ${o.source} (the first build takes several minutes)`);
    must(run(buildArgs(o.source, image, file), loud), `docker build of ${image}`);
  }
  // A new start replaces the old container; the volume (database, recipes, results) and the sandboxes stay.
  if (run(["container", "inspect", CONTAINER], quiet).status === 0) {
    say(`replacing the running ${CONTAINER} container`);
    must(run(["rm", "-f", CONTAINER], quiet), `docker rm ${CONTAINER}`);
  }
  must(run(runArgs(o), quiet), `docker run ${IMAGE}`);
  say(startedText(o.port, o.root));
}

const liteUsage = {
  start: "gespann lite start [--port 3737] [--root <folder>] [--source <checkout or Git URL>] [--build]",
  stop: "gespann lite stop",
  status: "gespann lite status",
  logs: "gespann lite logs [--tail 200] [--follow]",
};

const liteFlags = {
  start: { port: "string", root: "string", source: "string", build: "boolean" },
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
export function liteCommand(sub: string | undefined, flags: Record<string, string | boolean>, say: (s: string) => void, run: Docker = docker): void {
  const usage = liteHelp(sub);
  const options: Record<string, string> = liteFlags[sub as keyof typeof liteFlags] ?? {};
  for (const [key, value] of Object.entries(flags)) {
    if (!Object.hasOwn(options, key)) throw new Error(`unknown option --${key}. Usage: ${usage}`);
    if (options[key] === "string" && (typeof value !== "string" || !value.trim())) throw new Error(`--${key} requires a value. Usage: ${usage}`);
    if (options[key] === "boolean" && value !== true) throw new Error(`--${key} does not take a value. Usage: ${usage}`);
  }
  switch (sub) {
    case "start":
      return start(liteOptions(flags), say, run);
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
      const tail = String(flags.tail ?? "200");
      if (!/^\d+$/.test(tail)) throw new Error("--tail requires a non-negative integer");
      must(run(["logs", "--tail", tail, ...(flags.follow === true ? ["--follow"] : []), CONTAINER], loud), `docker logs ${CONTAINER}`);
      return;
    }
    default:
      throw new Error("usage: gespann lite start|stop|status|logs; see gespann help");
  }
}
