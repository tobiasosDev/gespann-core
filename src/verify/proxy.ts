import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

/**
 * The recording proxy for an HTTP API the copy calls (an LLM, OCR or search provider): the app sends
 * its calls to a local address instead of the provider, and the proxy answers each from a recording.
 * A call without one goes to the real provider with the project's key when the run allows it, and its
 * answer is recorded, so the next run replays it. The key stays in this process: the app gets a
 * placeholder and never sees it (docs/access.md).
 */

/** How the recipe declares the proxy for one outside service (`access[].proxy`). */
export interface ProxySpec {
  /** The provider's base address, e.g. `https://api.anthropic.com`. */
  upstream: string;
  /** The environment variable the app reads for the provider's address, e.g. `ANTHROPIC_BASE_URL`. */
  url: string;
  /** Where the key goes: `bearer` (Authorization: Bearer) or a header name such as `x-api-key`. */
  auth: string;
  /** Repo-relative directory of recorded answers, replayed first. */
  recordings?: string;
  /**
   * When the real provider answers on a PR that does not change the service's code: `miss` (the
   * default), a call without a recording, while the budget lasts; `never`, no call at all. A PR that
   * changes the service's code always reaches the real provider for every call when a key is stored.
   */
  live: "miss" | "never";
  /** Calls to the real provider per run at most; past it a call without a recording fails. */
  budget: number;
  /** Fields of a JSON request body that differ between identical calls (ids, times), left out of matching: `metadata.user_id`. */
  ignore: string[];
}

/** Ready-made settings for providers whose SDKs read a base-address variable. */
export const PRESETS: Record<string, Pick<ProxySpec, "upstream" | "url" | "auth">> = {
  anthropic: { upstream: "https://api.anthropic.com", url: "ANTHROPIC_BASE_URL", auth: "x-api-key" },
  openai: { upstream: "https://api.openai.com/v1", url: "OPENAI_BASE_URL", auth: "bearer" },
  openrouter: { upstream: "https://openrouter.ai/api/v1", url: "OPENROUTER_BASE_URL", auth: "bearer" },
  mistral: { upstream: "https://api.mistral.ai", url: "MISTRAL_BASE_URL", auth: "bearer" },
};

/** What one proxy process does in this run. */
export interface ProxyConfig {
  name: string;
  upstream: string;
  auth: string;
  /** `all`: every call goes to the real provider; `miss`: only calls without a recording; `none`: never. */
  live: "all" | "miss" | "none";
  budget: number;
  ignore: string[];
  /** Directories with recordings, read in order; the first holds the repo's. */
  read: string[];
  /** Where new recordings go. */
  write?: string;
  /** Where a call without a recording leaves its request. */
  misses?: string;
  /** Where the proxy keeps its counts. */
  stats?: string;
  port?: number;
}

export interface ProxyStats {
  replayed: number;
  live: number;
  missed: number;
  /** Live calls refused because the budget was spent. */
  overBudget: number;
}

interface Recorded {
  status: number;
  headers: Record<string, string>;
  text?: string;
  base64?: string;
}

interface Recording {
  request: { method: string; path: string; body: string };
  responses: Recorded[];
}

/** The placeholder the app gets instead of the key, so its SDK starts; the proxy replaces it. */
export const PLACEHOLDER = "gespann-proxy-holds-the-key";

/** Headers that carry a credential: never forwarded from the app, never recorded. */
const CREDENTIALS = ["authorization", "x-api-key", "api-key", "x-goog-api-key", "proxy-authorization", "cookie"];
/** Response headers that describe the transfer, not the answer. */
const TRANSFER = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie", "date"]);

/** A JSON value with object keys sorted and the `ignore` paths removed, so equal calls hash equal. */
function canonical(value: unknown, ignore: string[], at = ""): unknown {
  if (Array.isArray(value)) return value.map((v) => canonical(v, ignore, at));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const path = at ? `${at}.${k}` : k;
      if (ignore.includes(path)) continue;
      out[k] = canonical((value as Record<string, unknown>)[k], ignore, path);
    }
    return out;
  }
  return value;
}

/** The recording key of a call: method, path with query, and the body (JSON canonical, else its bytes). */
export function callKey(method: string, path: string, body: Buffer, ignore: string[] = []): string {
  let shown: string;
  try {
    shown = JSON.stringify(canonical(JSON.parse(body.toString("utf8")), ignore));
  } catch {
    shown = createHash("sha256").update(body).digest("hex");
  }
  return createHash("sha256").update(`${method.toUpperCase()} ${path}\n${shown}`).digest("hex");
}

const fileOf = (dir: string, key: string) => join(dir, `${key.slice(0, 32)}.json`);

function readRecording(dirs: string[], key: string): Recording | undefined {
  for (const dir of dirs) {
    const f = fileOf(dir, key);
    if (!existsSync(f)) continue;
    try {
      const r = JSON.parse(readFileSync(f, "utf8")) as Recording;
      if (Array.isArray(r.responses) && r.responses.length) return r;
    } catch {
      // a broken file counts as none
    }
  }
  return undefined;
}

/** `text` with every occurrence of the key replaced, before anything reaches a file. */
const redact = (text: string, key: string) => (key.length >= 8 ? text.split(key).join("[key]") : text);

function bodyOf(buf: Buffer): { text: string } | { base64: string } {
  const text = buf.toString("utf8");
  return Buffer.from(text, "utf8").equals(buf) ? { text } : { base64: buf.toString("base64") };
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

function send(res: ServerResponse, r: Recorded): void {
  const body = r.base64 !== undefined ? Buffer.from(r.base64, "base64") : Buffer.from(r.text ?? "", "utf8");
  res.writeHead(r.status, { ...r.headers, "content-length": String(body.length) });
  res.end(body);
}

/** 400: no SDK retries it, so a miss stays one miss instead of a retry storm. */
function refuse(res: ServerResponse, type: string, message: string): void {
  send(res, { status: 400, headers: { "content-type": "application/json" }, text: JSON.stringify({ type: "error", error: { type, message } }) });
}

export interface RunningProxy {
  url: string;
  stats: ProxyStats;
  close(): Promise<void>;
}

/** Starts the proxy on 127.0.0.1; `secret` is the provider key, empty when none is stored. */
export async function startProxy(cfg: ProxyConfig, secret: string): Promise<RunningProxy> {
  const upstream = new URL(cfg.upstream);
  const prefix = upstream.pathname.replace(/\/+$/, "");
  const stats: ProxyStats = { replayed: 0, live: 0, missed: 0, overBudget: 0 };
  const seen = new Map<string, number>();
  const saveStats = () => {
    if (cfg.stats) writeFileSync(cfg.stats, `${JSON.stringify(stats)}\n`);
  };
  saveStats();
  for (const d of [cfg.write, cfg.misses]) if (d) mkdirSync(d, { recursive: true });

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? "GET";
    const path = req.url ?? "/";
    if (path === "/__gespann/health") return send(res, { status: 200, headers: { "content-type": "application/json" }, text: JSON.stringify({ ok: true, stats }) });
    const body = await readBody(req);
    const id = callKey(method, path, body, cfg.ignore);
    const nth = seen.get(id) ?? 0;
    seen.set(id, nth + 1);
    const label = `${method} ${path.split("?")[0]}`;

    const recorded = cfg.live === "all" ? undefined : readRecording(cfg.read, id);
    if (recorded) {
      stats.replayed++;
      saveStats();
      // The n-th identical call gets the n-th recorded answer, or the last one (a retry after it).
      return send(res, recorded.responses[Math.min(nth, recorded.responses.length - 1)] as Recorded);
    }

    const sent = redact(body.toString("utf8"), secret);
    const miss = (type: string, why: string) => {
      stats.missed++;
      if (type === "gespann_budget") stats.overBudget++;
      saveStats();
      if (cfg.misses) writeFileSync(join(cfg.misses, `${id.slice(0, 16)}-${nth}.json`), `${JSON.stringify({ method, path, body: sent, why }, null, 1)}\n`);
      refuse(res, type, `gespann has no recorded answer for ${label} (${cfg.name}, call ${id.slice(0, 12)}): ${why}`);
    };
    // Only a path on the provider: an absolute or odd target could carry the key to another host.
    const target = path.startsWith("/") ? new URL(`${upstream.origin}${path.startsWith(prefix) ? path : `${prefix}${path}`}`) : undefined;
    if (target?.origin !== upstream.origin) return refuse(res, "gespann_proxy", `not a path on ${upstream.origin}: ${label}`);
    if (!secret) return miss("gespann_replay_miss", "no key is stored for it");
    if (cfg.live === "none") return miss("gespann_replay_miss", "this run does not reach the real provider");
    if (stats.live >= cfg.budget) return miss("gespann_budget", `the run's budget of ${cfg.budget} real calls is spent`);

    stats.live++;
    saveStats();
    const drop = new Set(["host", "connection", "content-length", "transfer-encoding", "accept-encoding", ...CREDENTIALS, cfg.auth.toLowerCase()]);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !drop.has(k)) headers[k] = Array.isArray(v) ? v.join(", ") : v;
    headers["accept-encoding"] = "identity";
    if (cfg.auth.toLowerCase() === "bearer") headers.authorization = `Bearer ${secret}`;
    else headers[cfg.auth.toLowerCase()] = secret;
    let answer: Recorded;
    try {
      const r = await fetch(target, { method, headers, redirect: "manual", ...(["GET", "HEAD"].includes(method) ? {} : { body: new Uint8Array(body) }) });
      const raw = Buffer.from(await r.arrayBuffer());
      const text = raw.toString("utf8");
      const clean = Buffer.from(text, "utf8").equals(raw) ? Buffer.from(redact(text, secret), "utf8") : raw;
      const kept: Record<string, string> = {};
      r.headers.forEach((v, k) => {
        if (!TRANSFER.has(k)) kept[k] = redact(v, secret);
      });
      answer = { status: r.status, headers: kept, ...bodyOf(clean) };
    } catch (err) {
      return send(res, { status: 502, headers: { "content-type": "application/json" }, text: JSON.stringify({ type: "error", error: { type: "gespann_upstream", message: `${cfg.name} did not answer: ${(err as Error).message}` } }) });
    }
    // Only answers worth replaying: a 5xx or 429 is the provider's bad moment, not its answer.
    if (cfg.write && answer.status < 500 && answer.status !== 429) {
      const rec: Recording = readRecording([cfg.write], id) ?? { request: { method, path, body: sent }, responses: [] };
      rec.responses.push(answer);
      writeFileSync(fileOf(cfg.write, id), `${JSON.stringify(rec, null, 1)}\n`);
    }
    send(res, answer);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (!res.headersSent) refuse(res, "gespann_proxy", (err as Error).message);
      else res.destroy();
    });
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(cfg.port ?? 0, "127.0.0.1", () => ok());
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}${prefix}`,
    stats,
    close: () => new Promise((ok) => server.close(() => ok())),
  };
}

/** The counts a proxy left in its stats file; zeros when it never started. */
export function readStats(file: string): ProxyStats {
  try {
    const s = JSON.parse(readFileSync(file, "utf8")) as Partial<ProxyStats>;
    return { replayed: s.replayed ?? 0, live: s.live ?? 0, missed: s.missed ?? 0, overBudget: s.overBudget ?? 0 };
  } catch {
    return { replayed: 0, live: 0, missed: 0, overBudget: 0 };
  }
}
