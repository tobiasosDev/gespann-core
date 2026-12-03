import { createHash } from "node:crypto";
import { spawn, spawnSync, type SpawnSyncOptions } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { parse, stringify } from "smol-toml";

/**
 * Tester agents besides Codex: Claude Code, GitHub Copilot CLI and Grok. The orchestrator runs every
 * agent step as `gespann agent <name> …` in the sandbox (Codex keeps its own `codex exec`). This command
 * installs the CLI on first use, reads the user's key from a file and deletes that file before the agent
 * starts, gives the agent the browser tools Codex has (the MCP servers in Codex's config.toml), and
 * writes the agent's last message where `codex exec -o` would.
 */
export const TESTER_AGENTS = ["claude", "copilot", "grok"] as const;
export type TesterAgent = (typeof TESTER_AGENTS)[number];

export function isTesterAgent(s: string): s is TesterAgent {
  return (TESTER_AGENTS as readonly string[]).includes(s);
}

/** An MCP server from Codex's config, with `env_vars` and header variables read from the environment. */
export interface McpServer {
  name: string;
  required: boolean;
  command?: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  url?: string;
  headers: Record<string, string>;
  startupTimeoutSec?: number;
  toolTimeoutSec?: number;
}

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const strMap = (v: unknown): Record<string, string> =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string")) : {};
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

/** The enabled `[mcp_servers.*]` of a Codex config.toml. `env` is the environment they would get from Codex. */
export function mcpServersFromCodex(toml: string, env: NodeJS.ProcessEnv, warn = say): McpServer[] {
  const servers = parse(toml).mcp_servers;
  if (servers === undefined) return [];
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) throw new Error("invalid MCP servers table");
  const out: McpServer[] = [];
  for (const [name, value] of Object.entries(servers)) {
    const s = record(value);
    if (s.enabled === false) continue;
    const required = name === "browser" || s.required === true;
    const command = string(s.command) || undefined;
    const url = string(s.url) || undefined;
    if (!command && !url) {
      if (required) throw new Error("Required MCP server needs a command or URL");
      warn(`Optional MCP server ${JSON.stringify(name)} needs a command or URL. Check the sandbox's MCP configuration.`);
      continue;
    }
    const vars: Record<string, string> = {};
    for (const k of strs(s.env_vars)) if (env[k] !== undefined) vars[k] = env[k] as string;
    const headers = strMap(s.http_headers);
    for (const [h, k] of Object.entries(strMap(s.env_http_headers))) if (env[k] !== undefined) headers[h] = env[k] as string;
    if (typeof s.bearer_token_env_var === "string" && env[s.bearer_token_env_var]) headers.Authorization = `Bearer ${env[s.bearer_token_env_var]}`;
    out.push({
      name,
      required,
      command,
      args: strs(s.args),
      env: { ...vars, ...strMap(s.env) },
      cwd: typeof s.cwd === "string" ? s.cwd : undefined,
      url,
      headers,
      startupTimeoutSec: num(s.startup_timeout_sec),
      toolTimeoutSec: num(s.tool_timeout_sec),
    });
  }
  return out;
}

/** Claude Code's `--mcp-config` file. */
export function claudeMcpConfig(servers: McpServer[]): string {
  const mcpServers = Object.fromEntries(
    servers.map((s) => [s.name, s.command ? { type: "stdio", command: s.command, args: s.args, env: s.env } : { type: "http", url: s.url, headers: s.headers }]),
  );
  return JSON.stringify({ mcpServers });
}

/** Copilot CLI's `--additional-mcp-config` file: every tool of each server allowed. */
export function copilotMcpConfig(servers: McpServer[]): string {
  const mcpServers = Object.fromEntries(
    servers.map((s) => [
      s.name,
      s.command
        ? { type: "local", command: s.command, args: s.args, env: s.env, ...(s.cwd ? { cwd: s.cwd } : {}), tools: ["*"] }
        : { type: "http", url: s.url, headers: s.headers, tools: ["*"] },
    ]),
  );
  return JSON.stringify({ mcpServers });
}

/** Grok's `config.toml` with its `[mcp_servers]` replaced by `servers`; the installer's settings stay. */
export function grokConfig(existing: string, servers: McpServer[]): string {
  let base: Record<string, unknown> = {};
  try {
    base = existing.trim() ? (parse(existing) as Record<string, unknown>) : {};
  } catch {
    // A config Grok cannot read either: start over, Grok writes its own settings again.
  }
  const mcp_servers = Object.fromEntries(
    servers.map((s) => {
      const t: Record<string, unknown> = s.command ? { command: s.command, args: s.args, env: s.env } : { url: s.url, headers: s.headers };
      if (s.startupTimeoutSec) t.startup_timeout_sec = s.startupTimeoutSec;
      if (s.toolTimeoutSec) t.tool_timeout_sec = s.toolTimeoutSec;
      return [s.name, t];
    }),
  );
  return stringify({ ...base, cli: { ...record(base.cli), auto_update: false }, mcp_servers });
}

/** The environment variable that carries the user's key to the agent. */
export function keyVariable(agent: TesterAgent, key: string): string {
  if (agent === "claude") return key.startsWith("sk-ant-oat") ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY";
  if (agent === "copilot") return "COPILOT_GITHUB_TOKEN";
  return "XAI_API_KEY";
}

/** Copilot takes its prompt as an argument; one argument may hold at most 128 KiB on Linux. */
const MAX_ARG = 100_000;

export interface Launch {
  bin: string;
  args: string[];
  /** Written to the agent's stdin; otherwise stdin is empty. */
  stdin?: string;
  env: Record<string, string>;
}

export interface LaunchOpts {
  model?: string;
  effort?: string;
  prompt: string;
  promptFile: string;
  /** Claude Code's MCP config file, Copilot's; Grok reads its config.toml. */
  mcpFile?: string;
}

/** How each CLI runs one prompt headless, with every tool allowed and nothing asked. */
export function launch(agent: TesterAgent, o: LaunchOpts): Launch {
  const model = o.model ? ["--model", o.model] : [];
  if (agent === "claude") {
    return {
      bin: "claude",
      // Only the user's settings: hooks and settings the PR puts into .claude/ do not run in the tester.
      args: [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--dangerously-skip-permissions",
        "--setting-sources",
        "user",
        ...model,
        ...(o.effort ? ["--effort", o.effort] : []),
        ...(o.mcpFile ? ["--mcp-config", o.mcpFile, "--strict-mcp-config"] : []),
      ],
      stdin: o.prompt,
      // IS_SANDBOX lets it skip permissions as root. Its key scrub stays off: it forces every command
      // into Claude Code's own sandbox (bubblewrap, socat, no Docker socket), where the copy cannot run.
      // Like Codex's OpenRouter key, the key is within reach of the commands the agent runs.
      env: { IS_SANDBOX: "1", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    };
  }
  if (agent === "copilot") {
    const prompt = Buffer.byteLength(o.prompt, "utf8") <= MAX_ARG ? o.prompt : `Your task is in the file ${o.promptFile}. Read all of it first, then do exactly what it says.`;
    return {
      bin: "copilot",
      args: [
        "-p",
        prompt,
        "--output-format",
        "json",
        "--allow-all",
        "--no-ask-user",
        "--no-color",
        "--no-auto-update",
        // Its own GitHub tools would act with the user's token; the tester needs none of them.
        "--disable-builtin-mcps",
        "--secret-env-vars",
        "COPILOT_GITHUB_TOKEN",
        ...model,
        ...(o.mcpFile ? ["--additional-mcp-config", `@${o.mcpFile}`] : []),
      ],
      env: { COPILOT_AUTO_UPDATE: "false" },
    };
  }
  return {
    bin: "grok",
    args: ["--prompt-file", o.promptFile, "--output-format", "json", "--always-approve", "--no-memory", ...(o.model ? ["-m", o.model] : []), ...(o.effort ? ["--effort", o.effort] : [])],
    env: { GROK_MEMORY: "0" },
  };
}

export type TesterErrorCode = "sign-in" | "quota" | "model" | "capabilities" | "mcp" | "outage" | "output-limit" | "unknown";

const GROK_OUTPUT_LIMIT_MIB = 16;
const GROK_OUTPUT_LIMIT = GROK_OUTPUT_LIMIT_MIB * 1024 * 1024;

const CLI_NAMES = { claude: "Claude Code", copilot: "GitHub Copilot", grok: "Grok" };

export class TesterError extends Error {
  readonly agent: TesterAgent;
  readonly code: TesterErrorCode;
  readonly reset: string | undefined;

  constructor(agent: TesterAgent, code: TesterErrorCode, reset?: string) {
    const messages: Record<TesterErrorCode, string> = {
      "sign-in": "refused your credentials. Reconnect the tester in Settings or replace its key.",
      quota: `reported a plan or quota limit${reset ? ` (resets ${reset})` : ""}. Retry after the limit resets or check your plan and billing.`,
      model: "cannot use the selected model. Choose a model available on your plan in Settings.",
      capabilities: "cannot use tools or read screenshots with the selected model. Choose a model with both capabilities in Settings.",
      mcp: "could not load the browser tools. Check the sandbox's MCP configuration and browser service, then retry.",
      outage: "is temporarily unavailable. Retry once the provider is back.",
      "output-limit": `could not finish the tester step because its JSON output exceeded ${GROK_OUTPUT_LIMIT_MIB} MiB. Retry with a shorter tester step.`,
      unknown: "could not finish the tester step. Check the tester log for details, then retry.",
    };
    super(`${CLI_NAMES[agent]} ${messages[code]}`);
    this.name = "TesterError";
    this.agent = agent;
    this.code = code;
    this.reset = reset;
  }
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const string = (value: unknown): string => (typeof value === "string" ? value : "");

function isMcpFailure(message: string): boolean {
  return /\b(?:mcp|browser tools?)\b[^\n]*(?:failed to (?:connect|initialize|load|start)|not connected|connection (?:failed|closed|refused|timed out)|initialization (?:failed|timed out)|startup (?:failed|timed out))|\bmcp server\b[^\n]{0,100}\bfailed:|\b(?:failed|unable|could not) to (?:connect|initialize|load|start|read|configure)[^\n]*\b(?:mcp|browser tools?)\b/i.test(message);
}

function classify(message: string): TesterErrorCode {
  if (/(?:does not|doesn't|do not|cannot|can't) support (?:[^\n]{0,35} )?(?:tools?|function call|images?|vision)|(?:tools?|tool calling|tool use|function calling|images?|image input|vision) (?:is |are )?not supported|unsupported (?:modality|image input|tool use|function calling)|\b(?:unsupported_tools|unsupported_image|unsupported_vision|unsupported_modality)\b|only supports? text/i.test(message)) return "capabilities";
  if (/\b(?:model_not_found|model_not_available|model_not_supported|model_not_entitled)\b|\b(?:unknown|invalid|unsupported|unrecognized) model\b|\b(?:no access|not entitled|do not have access|don't have access) to (?:this |the )?model\b|\bmodel\b[^\n]{0,120}(?:not found|does not exist|not available|not supported|not enabled|not accessible)/i.test(message)) return "model";
  if (/\b(?:rate_limit\w*|\w+_rate_limited|quota\w*|billing_error|account_on_hold|credits_required|ai_credit_soft_cap_exhausted|insufficient_quota|session_limits)\b|(?:rate|usage|plan|credit|spending|request|monthly) limit|credit balance|out of credits|payment required|too many requests|you.ve hit your (?:\d+-hour |session |weekly |monthly )?limit|\b(?:402|429)\b/i.test(message)) return "quota";
  if (/\b(?:authentication(?:_failed|_error)?|unauthorized|invalid_token|invalid_grant|oauth_org_not_allowed|no_account)\b|not authenticated|not logged in|not signed in|invalid (?:api[- ]?key|x-api-key|credentials|(?:access )?token)|(?:token|sign-in|credentials)[^\n]{0,35}(?:expired|revoked|invalid)|please (?:run \/login|log ?in|sign in)|\b401\b/i.test(message)) return "sign-in";
  if (/\b(?:service_unavailable|server_error|api_error|overloaded(?:_error)?)\b|service unavailable|internal server error|bad gateway|gateway timeout|provider outage|\b(?:500|502|503|504|529)\b/i.test(message)) return "outage";
  return "unknown";
}

function resetTime(value: unknown): string | undefined {
  if (typeof value === "number" || /^\d{10,13}$/.test(string(value))) {
    const n = Number(value);
    const time = new Date(n < 1e12 ? n * 1000 : n);
    if (Number.isFinite(time.getTime()) && n > 0) return time.toISOString();
  }
  // ISO timestamps, HTTP dates, and the local time Claude prints with its usage limit.
  const time = string(value).trim().replace(/\.$/, "");
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(time) && Number.isFinite(Date.parse(time))) return time;
  if (/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), /.test(time) && Number.isFinite(Date.parse(time))) return time;
  if (/^(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2},?(?: at)? )?\d{1,2}(?::\d{2}(?: ?[ap]m)?| ?[ap]m)(?: \([A-Za-z0-9_+:/-]+\))?$/i.test(time)) return time;
  if (/^in \d+ ?(?:s|m|h|seconds?|minutes?|hours?)$/i.test(time)) return time;
  return undefined;
}

/** Reads provider events separately from model answers and keeps only a short diagnostic tail. */
export class LastMessage {
  private last = "";
  private delta = "";
  private messageId = "";
  private plain: string[] = [];
  private doc: string[] = [];
  private docBytes = 0;
  private outputLimitExceeded = false;
  private depth = 0;
  private reported?: { message: string; code: TesterErrorCode; reset?: string };
  private quotaReset?: string;
  private readonly failedServers = new Set<string>();
  private readonly connectedServers = new Set<string>();
  private readonly agent: TesterAgent;
  private readonly servers: ReadonlyMap<string, boolean>;

  constructor(agent: TesterAgent, servers: readonly Pick<McpServer, "name" | "required">[] = []) {
    this.agent = agent;
    this.servers = new Map(servers.map((server) => [server.name, server.required]));
  }

  /** Grok pretty-prints one object. Find its closing brace before reading any following warnings. */
  private grokEvent(line: string): Record<string, unknown> | undefined {
    if (!this.doc.length && !line.startsWith("{")) return;
    this.docBytes += Buffer.byteLength(line, "utf8") + (this.doc.length ? 1 : 0);
    if (this.docBytes > GROK_OUTPUT_LIMIT) {
      this.doc = [];
      this.outputLimitExceeded = true;
      return;
    }
    this.doc.push(line);
    // An unescaped line break is invalid inside a JSON string, so quote state is local to this line.
    let quoted = false;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (escaped) escaped = false;
      else if (quoted && ch === "\\") escaped = true;
      else if (ch === '"') quoted = !quoted;
      else if (!quoted && ch === "{") this.depth++;
      else if (!quoted && ch === "}" && --this.depth === 0) {
        this.doc[this.doc.length - 1] = line.slice(0, i + 1);
        const json = this.doc.join("\n");
        this.doc = [];
        this.docBytes = 0;
        this.note(line.slice(i + 1));
        try {
          return record(JSON.parse(json));
        } catch {
          this.note(json);
          return;
        }
      }
    }
  }

  line(l: string): void {
    if (this.outputLimitExceeded) return;
    const line = l.trim();
    if (!line) return;
    if (this.agent === "grok") {
      const ev = this.grokEvent(line);
      if (ev) {
        if (ev.type === "error" || ev.is_error === true || ev.error || string(ev.subtype).startsWith("error")) this.report(ev);
        else if (typeof ev.text === "string") this.last = ev.text;
      } else if (!this.doc.length && !this.outputLimitExceeded) {
        this.note(line);
      }
      return;
    }

    let ev: Record<string, unknown>;
    try {
      ev = record(JSON.parse(line));
    } catch {
      this.note(line);
      return;
    }
    if (this.agent === "claude") this.claudeEvent(ev);
    else this.copilotEvent(ev);
  }

  private report(ev: Record<string, unknown>): void {
    const error = record(ev.error);
    const messages = [ev.message, ev.result, ...strs(ev.errors), error.message, ev.error].map(string).filter(Boolean);
    const remaining = messages.filter((message) => !this.mcpDiagnostic(message));
    if (messages.length && !remaining.length) return;
    const message = remaining.join("\n");
    const detail = [
      message, ev.errorType, ev.errorCode, ev.providerErrorCode, ev.providerErrorType,
      ev.status, ev.statusCode, ev.code, error.type, error.code, error.status,
    ].map((value) => typeof value === "number" ? String(value) : string(value)).join("\n");
    const code = classify(detail);
    // A final envelope may only say "error_during_execution" after an earlier specific error.
    if (code === "unknown" && this.reported?.code && this.reported.code !== "unknown") return;
    const reset = resetTime(ev.resetsAt ?? ev.resetAt ?? ev.reset_at ?? ev.resets_at ?? error.resetsAt ?? error.reset_at);
    this.reported = { message, code, reset: reset ?? (code === this.reported?.code ? this.reported.reset : undefined) };
  }

  private mcpStatus(name: unknown, status: unknown): void {
    const server = string(name);
    if (!this.servers.has(server)) return;
    if (status === "connected") {
      this.failedServers.delete(server);
      this.connectedServers.add(server);
    } else if (/^(?:failed|error|needs-auth|disabled|not_configured)$/.test(string(status))) {
      this.connectedServers.delete(server);
      this.failedServers.add(server);
    }
  }

  private mcpDiagnostic(line: string): boolean {
    const match = line.match(/\bMCP (?:server|client)\s+(?:"([^"]+)"|'([^']+)'|`([^`]+)`|([\w-]+))(?=[:\s]|$)([^\n]*)/i);
    const name = match?.[1] ?? match?.[2] ?? match?.[3] ?? match?.[4] ?? (/\bbrowser tools?\b/i.test(line) ? "browser" : "");
    if (!name || !this.servers.has(name)) return false;
    if (/^\s*:?[ \t]*(?:successfully )?(?:connected|reconnected)\b/i.test(match?.[5] ?? "")) {
      this.mcpStatus(name, "connected");
      return true;
    }
    if (!isMcpFailure(line)) return false;
    // A startup warning on stderr can arrive after the connection status on stdout.
    if (!this.connectedServers.has(name)) this.mcpStatus(name, "failed");
    return true;
  }

  private claudeEvent(ev: Record<string, unknown>): void {
    if (ev.type === "system" && ev.subtype === "init" && Array.isArray(ev.mcp_servers)) {
      for (const server of ev.mcp_servers) this.mcpStatus(record(server).name, record(server).status);
    }
    if (ev.type === "rate_limit_event") {
      const info = record(ev.rate_limit_info);
      if (info.status === "rejected") {
        this.quotaReset = resetTime(info.resetsAt);
        this.report({ errorType: "rate_limit" });
      }
    } else if (ev.type === "result") {
      if (ev.is_error === true || ev.status === "error" || string(ev.subtype).startsWith("error")) this.report(ev);
      else {
        this.reported = undefined;
        if (typeof ev.result === "string") this.last = ev.result;
      }
    } else if (ev.type === "assistant") {
      const content = record(ev.message).content;
      const text = Array.isArray(content) ? content.map(record).filter((c) => c.type === "text").map((c) => string(c.text)).join("") : "";
      if (ev.error) this.report({ ...ev, message: text });
      else if (text.trim()) this.last = text;
    } else if (ev.type === "error") {
      this.report(ev);
    }
  }

  private copilotEvent(ev: Record<string, unknown>): void {
    if (ev.agentId) return;
    const data = record(ev.data);
    if (ev.type === "assistant.message_delta") {
      const id = string(data.messageId);
      if (id !== this.messageId) this.delta = "";
      this.messageId = id;
      this.delta += string(data.deltaContent);
    } else if (ev.type === "assistant.message") {
      const text = string(data.content) || this.delta;
      if (text.trim()) {
        this.last = text;
        if (data.phase === "final_answer") this.reported = undefined;
      }
      this.delta = "";
    } else if (ev.type === "result") {
      if (ev.is_error === true || ev.error || (typeof ev.exitCode === "number" && ev.exitCode !== 0)) this.report({ ...ev, ...data });
    } else if (ev.type === "session.error" || ev.type === "error") {
      this.report({ ...ev, ...data });
    } else if (ev.type === "session.mcp_server_status_changed") {
      this.mcpStatus(data.serverName, data.status);
    } else if (ev.type === "session.mcp_servers_loaded" && Array.isArray(data.servers)) {
      for (const server of data.servers) this.mcpStatus(record(server).name, record(server).status);
    }
  }

  get text(): string {
    if (this.outputLimitExceeded || this.reported || this.requiredMcpFailed()) return "";
    return this.delta.trim() ? this.delta : this.last;
  }

  /** Stderr and non-JSON stdout carry startup failures. They never become the answer. */
  note(line: string): void {
    if (!line.trim()) return;
    this.mcpDiagnostic(line);
    this.plain.push(line.slice(0, 2_000));
    if (this.plain.length > 20) this.plain.shift();
  }

  private requiredMcpFailed(): boolean {
    return [...this.failedServers].some((server) => this.servers.get(server) === true);
  }

  get failedOptionalServers(): string[] {
    return [...this.failedServers].filter((server) => this.servers.get(server) === false);
  }

  get failure(): string {
    return this.reported?.message || this.printed;
  }

  get printed(): string {
    return this.plain.join("\n").trim();
  }

  error(exitCode: number): TesterError | undefined {
    if (this.outputLimitExceeded) return new TesterError(this.agent, "output-limit");
    if (this.requiredMcpFailed()) return new TesterError(this.agent, "mcp");
    if (exitCode === 0 && !this.reported) return;
    const reportedCode = this.reported?.code;
    const code = reportedCode && reportedCode !== "unknown" ? reportedCode : classify(this.plain.filter((line) => !isMcpFailure(line)).join("\n"));
    const reset = code === "quota"
      ? this.reported?.reset ?? this.quotaReset ?? resetTime(`${this.failure}\n${this.printed}`.match(/\b(?:resets?(?: at)?|try (?:again|back) at)\s*[:=-]?\s*([^\n·]+)/i)?.[1])
      : undefined;
    return new TesterError(this.agent, code, reset);
  }
}

const say = (s: string): void => {
  process.stderr.write(`gespann: ${s}\n`);
};

function has(bin: string, env: NodeJS.ProcessEnv): boolean {
  return spawnSync("sh", ["-c", `command -v ${bin}`], { env, stdio: "ignore" }).status === 0;
}

/** Keep the installed CLI versions beside the launch arguments and output readers they were tested with. */
export const TESTER_CLI_VERSIONS = { claude: "2.1.332", copilot: "1.0.116", grok: "1.0.92" } as const;

const GROK_INSTALLER = "https://x.ai/cli/install.sh";
const GROK_INSTALLER_SHA256 = "0ce70941f83562045594be1c467cfe2f1454eb9c0d93c662b1942384ffa6d906";

function installGrok(version: string, env: NodeJS.ProcessEnv) {
  const download = spawnSync("curl", ["-fsSL", "--max-time", "30", GROK_INSTALLER], { env });
  if (download.status !== 0 || createHash("sha256").update(download.stdout).digest("hex") !== GROK_INSTALLER_SHA256) {
    throw new Error("Could not verify the Grok installer. Use a preinstalled Grok CLI or update the reviewed installer checksum.");
  }
  return spawnSync("bash", ["-s", "--", version], { env, input: download.stdout, stdio: ["pipe", "inherit", "inherit"] });
}

/** Installs an absent CLI into the sandbox's home. Preinstalled CLIs are managed by the sandbox owner. */
export function ensureCli(agent: TesterAgent, env: NodeJS.ProcessEnv): void {
  const bin = agent;
  if (has(bin, env)) return;
  const version = TESTER_CLI_VERSIONS[agent];
  say(`installing ${CLI_NAMES[agent]} ${version}`);
  const opts: SpawnSyncOptions = { env, stdio: ["ignore", "inherit", "inherit"] };
  const result = agent === "grok"
    ? installGrok(version, env)
    : spawnSync("npm", ["install", "-g", "--no-audit", "--no-fund", `${agent === "claude" ? "@anthropic-ai/claude-code" : "@github/copilot"}@${version}`], opts);
  if (result.status !== 0 || !has(bin, env)) throw new Error(`Could not install ${CLI_NAMES[agent]} ${version}. Check the sandbox's network and installer log, then retry.`);
}

export interface AgentRun {
  agent: TesterAgent;
  model?: string;
  effort?: string;
  promptFile: string;
  lastFile: string;
  logFile: string;
  /** The user's key; without one the agent signs in with its own login file (Grok's ~/.grok/auth.json). */
  keyFile?: string;
}

/** Runs one agent step. Provider failures raise TesterError and leave no answer. */
export async function runAgent(r: AgentRun): Promise<number> {
  // The key leaves its file before anything else runs.
  let key = "";
  if (r.keyFile) {
    try {
      key = readFileSync(r.keyFile, "utf8").trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    } finally {
      rmSync(r.keyFile, { force: true });
    }
  }
  // Clear any previous answer, including on a failure before launch.
  writeFileSync(r.lastFile, "");
  if (r.keyFile && !key) throw new TesterError(r.agent, "sign-in");
  const home = process.env.HOME ?? homedir();
  // Grok installs into ~/.grok/bin, npm into NPM_CONFIG_PREFIX (on PATH in every sandbox).
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${join(home, ".grok", "bin")}:${process.env.PATH ?? ""}` };
  const codexConfig = join(process.env.CODEX_HOME ?? join(home, ".codex"), "config.toml");
  let servers: McpServer[] = [];
  let mcpFile: string | undefined;
  try {
    if (existsSync(codexConfig)) servers = mcpServersFromCodex(readFileSync(codexConfig, "utf8"), env);
    if (r.agent === "grok") {
      const file = join(home, ".grok", "config.toml");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, grokConfig(existsSync(file) ? readFileSync(file, "utf8") : "", servers));
    } else if (servers.length) {
      mcpFile = join(dirname(r.logFile), `${r.agent}-mcp.json`);
      writeFileSync(mcpFile, r.agent === "claude" ? claudeMcpConfig(servers) : copilotMcpConfig(servers), { mode: 0o600 });
    }
  } catch {
    throw new TesterError(r.agent, "mcp");
  }
  if (servers.length) say(`tools for ${r.agent}: ${servers.map((s) => s.name).join(", ")} (from Codex's config)`);
  ensureCli(r.agent, env);

  const prompt = readFileSync(r.promptFile, "utf8");
  const l = launch(r.agent, { model: r.model, effort: r.effort, prompt, promptFile: r.promptFile, mcpFile });
  const log = createWriteStream(r.logFile);
  const last = new LastMessage(r.agent, servers);
  const child = spawn(l.bin, l.args, { env: { ...env, ...l.env, ...(key ? { [keyVariable(r.agent, key)]: key } : {}) }, stdio: ["pipe", "pipe", "pipe"] });
  key = "";
  const forward = (sig: NodeJS.Signals) => () => child.kill(sig);
  const onTerm = forward("SIGTERM");
  const onInt = forward("SIGINT");
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);
  child.stdin.on("error", () => {});
  child.stdin.end(l.stdin ?? "");
  // stderr goes to the log too, and its end into a failed step's error (an auth failure is often only there).
  createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", (line) => {
    log.write(`${line}\n`);
    last.note(line);
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    log.write(`${line}\n`);
    last.line(line);
  });
  const code = await new Promise<number>((resolve) => {
    child.on("error", (err) => {
      log.write(`gespann: could not start ${l.bin}: ${err.message}\n`);
      resolve(127);
    });
    child.on("close", (c) => resolve(c ?? 1));
  });
  process.off("SIGTERM", onTerm);
  process.off("SIGINT", onInt);
  for (const server of last.failedOptionalServers) {
    log.write(`gespann: Optional MCP server ${JSON.stringify(server)} could not load. Check the sandbox's MCP configuration.\n`);
  }
  await new Promise<void>((resolve) => log.end(resolve));
  const error = last.error(code);
  if (error) throw error;
  writeFileSync(r.lastFile, last.text);
  return code;
}
