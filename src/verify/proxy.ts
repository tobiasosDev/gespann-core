import { outputFilter } from "./output.ts";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";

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
  /** Command that checks the proxy from the service using it, after env.up. */
  ready?: string;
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
  /** Recordings from the first attempt, also eligible in live-all mode. */
  carry?: string;
  /** Where new recordings go. */
  write?: string;
  /** Where a call without a recording leaves its request. */
  misses?: string;
  /** Where the proxy keeps its counts. */
  stats?: string;
  /** JSONL file for faults in this run. */
  events?: string;
  /** Tester progress used to identify the active check at request start. */
  progress?: string;
  timeoutMs?: number;
  maxBytes?: number;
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
  frames?: string[];
}

interface RecordedRequest {
  method: string;
  path: string;
  body: string;
  bodyHash?: string;
  /** Absent on old recordings, which did not capture variants. */
  headers?: Record<string, string>;
}

interface Recording {
  request: RecordedRequest;
  responses: Recorded[];
  /** Captured with verified request dimensions and without lossy redaction in the match key. */
  matchingVersion?: 1;
}

export type ProxyEventType = "replay_miss" | "auth_failure" | "timeout" | "oversize";

/** The placeholder the app gets instead of the key, so its SDK starts; the proxy replaces it. */
export const PLACEHOLDER = "gespann-proxy-holds-the-key";

const TIMEOUT_MS = 60_000;
const MAX_BYTES = 16 * 1024 * 1024;
/** These headers describe negotiation (RFC 9110), API versions, beta features, or account scope. */
const VARIANT_HEADERS = [
  "accept", "accept-charset", "accept-language", "content-type", "api-version", "x-api-version",
  "anthropic-version", "anthropic-beta", "anthropic-workspace-id", "openai-beta", "openai-organization", "openai-project",
];
const CREDENTIALS = ["authorization", "x-api-key", "api-key", "x-goog-api-key", "proxy-authorization", "cookie"];
const CREDENTIAL_FIELDS = /^(?:api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|password|authorization)$/i;
const AUTH_ERRORS = new Set([
  "authentication_error", "authentication_failed", "permission_error", "permission_denied",
  "invalid_api_key", "invalid_token", "expired_token", "invalid_client", "invalid_grant", "invalid_credentials",
  "unauthenticated", "unauthorized", "forbidden", "insufficient_scope",
]);
const TRANSFER = new Set([
  "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive",
  "upgrade", "trailer", "te", "set-cookie", "set-cookie2", "date",
]);

const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

/** Sort object keys and remove ignored fields; arrays keep their order. */
function canonical(value: unknown, omit: (key: string, path: string, value: unknown) => boolean, at = ""): unknown {
  if (Array.isArray(value)) return value.map((v) => canonical(v, omit, at));
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().flatMap((key) => {
    const path = at ? `${at}.${key}` : key;
    return omit(key, path, record[key]) ? [] : [[key, canonical(record[key], omit, path)]];
  }));
}

function splitPath(path: string): [string, URLSearchParams] {
  const index = path.indexOf("?");
  return index < 0 ? [path, new URLSearchParams()] : [path.slice(0, index), new URLSearchParams(path.slice(index + 1))];
}

function describeRequest(
  method: string, path: string, body: Buffer, ignore: string[], headers: Record<string, string> | undefined,
  credentialField: (name: string) => boolean, secrets: Set<string>,
): { request: RecordedRequest; redacted: boolean } {
  const [route, query] = splitPath(path);
  let redacted = false;
  const stripCredentials = (params: URLSearchParams) => {
    for (const [name, value] of [...params]) {
      if (credentialField(name) || /^(?:key|token)$/i.test(name)) {
        redacted = true;
        secrets.add(value);
        params.delete(name);
      }
    }
  };
  stripCredentials(query);
  query.sort();
  const raw = body.toString("utf8");
  let text = raw;
  if (headers?.["content-type"]?.split(";")[0]?.trim().toLowerCase() === "application/x-www-form-urlencoded") {
    const form = new URLSearchParams(raw);
    stripCredentials(form);
    if (redacted) text = form.toString();
  } else {
    try {
      text = JSON.stringify(canonical(JSON.parse(raw), (name, at, value) => {
        const ignored = ignore.includes(at);
        const credential = credentialField(name);
        if (credential) {
          if (!ignored) redacted = true;
          if (typeof value === "string") secrets.add(value);
        }
        return ignored || credential;
      }));
    } catch {
      // Opaque requests match on bytes. Only UTF-8 can be shown in the request metadata.
    }
  }
  const filter = outputFilter(secrets);
  const clean = (value: string, values = secrets) => {
    const result = filter(redact(value, values));
    if (result !== value) redacted = true;
    return result;
  };
  const cleanedQuery = new URLSearchParams([...query].map(([name, value]) => [clean(name), clean(value)]));
  const escaped = escapedSecrets(secrets);
  const normalizedPath = clean(route, escaped) + (cleanedQuery.size ? `?${cleanedQuery}` : "");
  const binary = !Buffer.from(raw).equals(body);
  const cleanBody = binary ? "" : clean(text, escaped);
  const safeBytes = binary ? redactBytes(body, escaped) : cleanBody;
  if (binary && safeBytes !== body) redacted = true;
  const request = {
    method: method.toUpperCase(),
    path: normalizedPath,
    body: cleanBody,
    bodyHash: hash(safeBytes),
    ...(headers ? { headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, clean(value)])) } : {}),
  };
  return { request, redacted };
}

const baseKey = (r: RecordedRequest) => hash(JSON.stringify([r.method, r.path, r.bodyHash ?? hash(r.body)]));
const variantKey = (r: RecordedRequest) => hash(JSON.stringify([baseKey(r), r.headers ?? {}]));
const fileOf = (dir: string, key: string) => join(dir, `${key.slice(0, 32)}.json`);

export function callKey(method: string, path: string, body: Buffer, ignore: string[] = []): string {
  return baseKey(describeRequest(method, path, body, ignore, undefined, (name) => CREDENTIAL_FIELDS.test(name), new Set()).request);
}

/** Released proxies named files using the original path and the body before diagnostic redaction. */
function legacyKey(method: string, path: string, body: Buffer, ignore: string[]): string {
  let payload: string;
  try {
    payload = JSON.stringify(canonical(JSON.parse(body.toString("utf8")), (name, at) => name === "__proto__" || ignore.includes(at)));
  } catch {
    payload = hash(body);
  }
  return hash(`${method.toUpperCase()} ${path}\n${payload}`);
}

function readRecording(file: string): Recording | undefined {
  try {
    const r = JSON.parse(readFileSync(file, "utf8")) as Recording;
    if (typeof r.request?.method === "string" && typeof r.request.path === "string" && typeof r.request.body === "string"
      && Array.isArray(r.responses) && r.responses.length && r.responses.every((response) =>
        response && Number.isInteger(response.status) && response.status >= 200 && response.status <= 599
        && response.headers && typeof response.headers === "object" && !Array.isArray(response.headers)
        && Object.values(response.headers).every((value) => typeof value === "string")
        && (response.frames === undefined || (Array.isArray(response.frames) && response.frames.every((frame) => typeof frame === "string"))),
      )) return r;
  } catch {
    // A missing or broken recording counts as none.
  }
}

const authStatus = (status: number) => status === 401 || status === 403 || status === 407;

/** A response that varies on an untracked header cannot be replayed safely. */
function tracksVary(vary: string | null, tracked: Set<string>): boolean {
  return !vary || vary.toLowerCase().split(",").every((name) => {
    const field = name.trim();
    return !field || tracked.has(field);
  });
}

function responseHeader(headers: Record<string, string>, field: string): string {
  return Object.entries(headers).filter(([name]) => name.toLowerCase() === field).map(([, value]) => value).join(",");
}

function partialOrConditional(status: number, contentRange: string | null, contentType: string | null): boolean {
  return status === 206 || status === 304 || status === 412 || status === 416
    || Boolean(contentRange) || contentType?.split(";")[0]?.trim().toLowerCase() === "multipart/byteranges";
}

function replayable(rec: Recording, tracked: Set<string>, fixed: Set<string>, credentialField: (name: string) => boolean): boolean {
  // Before the matching rules were verified, header-aware cassettes could contain answers to
  // different forwarded requests under one key. The released format had no request headers.
  const modern = rec.request.headers !== undefined;
  if (modern !== (rec.matchingVersion === 1)) return false;
  const known = modern ? tracked : fixed;
  return rec.responses.every((answer) => {
    const contentType = responseHeader(answer.headers, "content-type");
    if (authStatus(answer.status) || partialOrConditional(answer.status, responseHeader(answer.headers, "content-range"), contentType)) return false;
    if (!tracksVary(responseHeader(answer.headers, "vary"), known)) return false;
    // Released cassettes may also contain provider-specific errors with a non-auth HTTP status.
    if (modern) return true;
    const body = recordedBody(answer).toString("utf8");
    const frames = answer.frames ?? (isSse(contentType) ? body.split(/(?:\r?\n){2}/) : undefined);
    return frames
      ? !frames.some((frame) => inspectAnswer(sseData(frame), credentialField).auth)
      : !inspectAnswer(body, credentialField).auth;
  });
}

function activeCheck(progress: string | undefined): { position: number; id?: string } | null {
  if (!progress) return null;
  try {
    const p = JSON.parse(readFileSync(progress, "utf8")) as { checks?: { result?: unknown; id?: unknown }[] };
    if (!Array.isArray(p.checks)) return null;
    const running = p.checks.flatMap((check, index) => check?.result === "running" ? [index] : []);
    if (running.length !== 1) return null;
    const index = running[0] as number;
    const id = p.checks[index]?.id;
    return { position: index + 1, ...(typeof id === "string" && /^[\w.-]{1,128}$/.test(id) ? { id } : {}) };
  } catch {
    // Progress might not exist yet, or the tester may be writing it.
    return null;
  }
}

function difference(request: RecordedRequest, candidate: RecordedRequest) {
  const [path, query] = splitPath(request.path);
  const [otherPath, otherQuery] = splitPath(candidate.path);
  const headers = request.headers ?? {};
  const otherHeaders = candidate.headers ?? {};
  return {
    method: request.method !== candidate.method,
    path: path !== otherPath,
    query: [...new Set([...query.keys(), ...otherQuery.keys()])].filter((k) => JSON.stringify(query.getAll(k)) !== JSON.stringify(otherQuery.getAll(k))),
    body: (request.bodyHash ?? hash(request.body)) !== (candidate.bodyHash ?? hash(candidate.body)),
    headers: candidate.headers === undefined ? [] : [...new Set([...Object.keys(headers), ...Object.keys(otherHeaders)])].filter((k) => headers[k] !== otherHeaders[k]),
  };
}

function nearest(request: RecordedRequest, entries: Iterable<RecordedRequest>) {
  let best;
  let score = Infinity;
  for (const candidate of entries) {
    const differs = difference(request, candidate);
    const distance = Number(differs.path) * 8 + Number(differs.method) * 4
      + Number(differs.body) + Number(differs.query.length > 0) + Number(differs.headers.length > 0);
    if (distance < score) {
      best = { call: (candidate.headers ? variantKey(candidate) : baseKey(candidate)).slice(0, 16), request: eventRequest(candidate), differs };
      score = distance;
    }
  }
  return best ?? null;
}

function eventRequest(request: RecordedRequest) {
  const [path, query] = splitPath(request.path);
  return { method: request.method, path, query: [...new Set(query.keys())], headers: Object.keys(request.headers ?? {}) };
}

function escapedSecrets(secrets: Set<string>): Set<string> {
  const escaped = new Set(secrets);
  for (const secret of secrets) {
    if (!secret) continue;
    escaped.add(JSON.stringify(secret).slice(1, -1));
    // URLSearchParams replaces invalid UTF-16 and handles percent encoding in query values.
    escaped.add(new URLSearchParams([["", secret]]).toString().slice(1));
  }
  return escaped;
}

function redact(text: string, secrets: Set<string>): string {
  for (const key of secrets) if (key) text = text.split(key).join("[key]");
  return text;
}

function redactBytes(body: Buffer, secrets: Set<string>): Buffer {
  for (const value of secrets) {
    if (!value) continue;
    const key = Buffer.from(value);
    const parts: Buffer[] = [];
    let start = 0;
    for (let hit = body.indexOf(key); hit >= 0; hit = body.indexOf(key, start)) {
      parts.push(body.subarray(start, hit), Buffer.from("[key]"));
      start = hit + key.length;
    }
    if (start) body = Buffer.concat([...parts, body.subarray(start)]);
  }
  return body;
}

function bodyOf(buf: Buffer): { text: string } | { base64: string } {
  const text = buf.toString("utf8");
  return Buffer.from(text, "utf8").equals(buf) ? { text } : { base64: buf.toString("base64") };
}

class Oversize extends Error {
  readonly part: "request" | "response";
  constructor(part: "request" | "response") {
    super(`${part} exceeds the size limit`);
    this.part = part;
  }
}

function readBody(req: IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = () => fail(signal.reason);
    const fail = (err: unknown) => {
      cleanup();
      req.pause();
      reject(err);
    };
    const data = (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) fail(new Oversize("request"));
      else chunks.push(chunk);
    };
    const end = () => {
      cleanup();
      resolve(Buffer.concat(chunks, size));
    };
    const cleanup = () => {
      req.off("data", data).off("end", end).off("aborted", fail);
      signal.removeEventListener("abort", stop);
    };
    if (Number(req.headers["content-length"]) > maxBytes) return fail(new Oversize("request"));
    req.on("data", data).once("end", end).once("aborted", fail);
    signal.addEventListener("abort", stop, { once: true });
  });
}

async function* responseChunks(body: Response["body"], maxBytes: number): AsyncGenerator<Buffer> {
  if (!body) return;
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Oversize("response");
    yield Buffer.from(chunk);
  }
}

/** Yield whole SSE frames as they arrive. A frame can span reads, as can a UTF-8 character or CRLF. */
async function* sseFrames(chunks: AsyncIterable<Buffer> | Iterable<Buffer>): AsyncGenerator<string> {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let lineStart = 0;
  let scanAt = 0;
  const newline = /\r\n|[\r\n]/g;
  for await (const chunk of chunks) {
    pending += decoder.write(chunk);
    newline.lastIndex = scanAt;
    let frameStart = 0;
    let match;
    while ((match = newline.exec(pending))) {
      if (match[0] === "\r" && newline.lastIndex === pending.length) break;
      if (match.index === lineStart) {
        yield pending.slice(frameStart, newline.lastIndex);
        frameStart = newline.lastIndex;
      }
      lineStart = newline.lastIndex;
    }
    scanAt = pending.length - Number(pending.endsWith("\r")) - frameStart;
    lineStart -= frameStart;
    pending = pending.slice(frameStart);
  }
  pending += decoder.end();
  if (pending) yield pending;
}

function sseData(frame: string): string {
  return frame.split(/\r\n|[\r\n]/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
}

function hasCredential(value: unknown, isCredential: (name: string) => boolean): boolean {
  return value !== null && typeof value === "object"
    && Object.entries(value).some(([name, nested]) => isCredential(name) || hasCredential(nested, isCredential));
}

function inspectAnswer(text: string, credentialField: (name: string) => boolean) {
  let auth = false;
  let credentials = false;
  try {
    const v = JSON.parse(text);
    const error = v?.error;
    auth = [error, error?.type, error?.code, error?.status, v?.code, v?.type].some(
      (code) => (typeof code === "string" && AUTH_ERRORS.has(code.toLowerCase())) || code === 401 || code === 403 || code === 407,
    );
    credentials = hasCredential(v, credentialField);
  } catch {
    // Providers can send ordinary text and binary responses as well.
  }
  return { auth, credentials };
}

function isSse(contentType: string | null | undefined): boolean {
  return contentType?.split(";")[0]?.trim().toLowerCase() === "text/event-stream";
}

function recordedBody(r: Recorded): Buffer {
  return r.base64 !== undefined ? Buffer.from(r.base64, "base64") : Buffer.from(r.text ?? "", "utf8");
}

function send(res: ServerResponse, r: Recorded): void {
  const body = recordedBody(r);
  res.writeHead(r.status, { ...r.headers, "content-length": String(body.length) });
  res.end(body);
}

function refuse(res: ServerResponse, type: string, message: string, status = 400): void {
  send(res, { status, headers: { "content-type": "application/json" }, text: JSON.stringify({ type: "error", error: { type, message } }) });
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value.join(", ") : value;
}

const connectionHeaders = (value: string | undefined | null) => value?.toLowerCase().split(",").map((name) => name.trim()) ?? [];

export interface RunningProxy {
  url: string;
  stats: ProxyStats;
  close(): Promise<void>;
}

/** Starts the proxy on 127.0.0.1; `secret` is the provider key, empty when none is stored. */
export async function startProxy(cfg: ProxyConfig, secret: string): Promise<RunningProxy> {
  const upstream = new URL(cfg.upstream);
  const prefix = upstream.pathname.replace(/\/+$/, "");
  const timeoutMs = cfg.timeoutMs ?? TIMEOUT_MS;
  const maxBytes = cfg.maxBytes ?? MAX_BYTES;
  const authHeader = cfg.auth.toLowerCase() === "bearer" ? "authorization" : cfg.auth.toLowerCase();
  const credentialHeaders = new Set([...CREDENTIALS, authHeader]);
  const credentialField = (name: string) => credentialHeaders.has(name.toLowerCase()) || CREDENTIAL_FIELDS.test(name);
  const tracked = new Set(VARIANT_HEADERS.filter((name) => !credentialHeaders.has(name)));
  // Both recording formats send identity regardless of the client's Accept-Encoding.
  const fixed = new Set(authHeader === "accept-encoding" ? [] : ["accept-encoding"]);
  const known = new Set([...tracked, ...fixed]);
  const eligible = (rec: Recording) => replayable(rec, known, fixed, credentialField);
  const stats: ProxyStats = { replayed: 0, live: 0, missed: 0, overBudget: 0 };
  const seen = new Map<string, number>();
  const saveStats = () => {
    if (cfg.stats) writeFileSync(cfg.stats, `${JSON.stringify(stats)}\n`);
  };
  saveStats();
  for (const d of [cfg.write, cfg.misses, cfg.events && dirname(cfg.events)]) if (d) mkdirSync(d, { recursive: true });

  const variants = new Map<string, string>();
  const carried = new Map<string, string>();
  const variantBases = new Set<string>();
  const legacy = new Map<string, { file: string; name: string } | null>();
  const legacyFiles = new Map<string, string>();
  const candidates = new Map<string, RecordedRequest>();
  for (const dir of new Set([...(cfg.carry ? [cfg.carry] : []), ...cfg.read])) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const file = join(dir, entry.name);
      const rec = readRecording(file);
      if (!rec || !eligible(rec)) continue;
      const r = rec.request;
      if (r.headers === undefined) {
        if (!legacyFiles.has(entry.name)) legacyFiles.set(entry.name, file);
        // Redacted or binary metadata is lossy. Only the original filename can match it.
        if (r.body.includes("[key]") || r.body.includes("\uFFFD")) continue;
        const { request, redacted } = describeRequest(r.method, r.path, Buffer.from(r.body), cfg.ignore, undefined, credentialField, new Set([secret, PLACEHOLDER]));
        if (redacted) continue;
        const base = baseKey(request);
        const entryAtBase = legacy.get(base);
        if (entryAtBase === undefined) legacy.set(base, { file, name: entry.name });
        else if (entryAtBase && entryAtBase.name !== entry.name) legacy.set(base, null);
        candidates.set(file, { ...request, body: "" });
        continue;
      }
      const id = variantKey(r);
      variantBases.add(baseKey(r));
      if (!variants.has(id)) variants.set(id, file);
      if (dir === cfg.carry && !carried.has(id)) carried.set(id, file);
      candidates.set(file, { ...r, body: "" });
    }
  }

  // Order newly captured answers by request arrival, even when the provider finishes them out of order.
  const written = new Map<string, number[]>();
  function record(id: string, nth: number, request: RecordedRequest, answer: Recorded, filter: (text: string) => string) {
    if (!cfg.write) return;
    // A credential returned in a response must not be kept as a replay input.
    const body = answer.base64 === undefined ? "" : Buffer.from(answer.base64, "base64").toString("latin1");
    const parts = [...Object.keys(answer.headers), ...Object.values(answer.headers), answer.text ?? "", body, ...(answer.frames ?? [])];
    if (parts.some((part) => filter(part) !== part)) return;
    const file = fileOf(cfg.write, id);
    const previous = readRecording(file);
    const rec: Recording = previous?.matchingVersion === 1 && variantKey(previous.request) === id && eligible(previous)
      ? previous : { request, responses: [], matchingVersion: 1 };
    const orders = written.get(id) ?? [];
    const later = orders.findIndex((order) => order > nth);
    const at = later < 0 ? orders.length : later;
    rec.responses.splice(rec.responses.length - orders.length + at, 0, answer);
    writeFileSync(`${file}.tmp`, `${JSON.stringify(rec, null, 1)}\n`, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    orders.splice(at, 0, nth);
    written.set(id, orders);
    if (cfg.read.includes(cfg.write)) {
      if (!variants.has(id)) variants.set(id, file);
      variantBases.add(baseKey(request));
      candidates.set(file, { ...request, body: "" });
    }
  }

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? "GET";
    const path = req.url ?? "/";
    if (path === "/__gespann/health") return send(res, { status: 200, headers: { "content-type": "application/json" }, text: JSON.stringify({ ok: true, stats }) });
    // Only a path on the provider: an absolute or odd target could carry the key to another host.
    const target = path.startsWith("/") ? new URL(`${upstream.origin}${path.startsWith(prefix) ? path : `${prefix}${path}`}`) : undefined;
    if (target?.origin !== upstream.origin) return refuse(res, "gespann_proxy", "the request target must be a path on the provider");

    const startedAt = new Date().toISOString();
    const check = activeCheck(cfg.progress);
    const deadline = AbortSignal.timeout(timeoutMs);
    const disconnected = new AbortController();
    res.once("close", () => disconnected.abort());
    const signal = AbortSignal.any([deadline, disconnected.signal]);
    const secrets = new Set([secret, PLACEHOLDER]);
    for (const name of credentialHeaders) {
      const value = headerValue(req.headers, name);
      if (value) secrets.add(value.replace(/^(?:Bearer|Basic) /i, ""));
    }
    const drop = new Set(["host", "accept-encoding", ...TRANSFER, ...credentialHeaders, ...connectionHeaders(headerValue(req.headers, "connection"))]);
    const dimensions: Record<string, string> = {};
    for (const name of tracked) {
      const value = headerValue(req.headers, name);
      if (value !== undefined && !drop.has(name)) dimensions[name] = value;
    }
    let { request } = describeRequest(method, path, Buffer.alloc(0), cfg.ignore, dimensions, credentialField, secrets);
    let id = variantKey(request);
    const event = (type: ProxyEventType, reason: string, status?: number) => {
      if (!cfg.events) return;
      const filter = outputFilter(secrets);
      const line = JSON.stringify({
        timestamp: new Date().toISOString(), startedAt, service: cfg.name, type, reason, status, check,
        call: id.slice(0, 16), request: eventRequest(request), nearest: nearest(request, candidates.values()),
      }, (key, value: unknown) => typeof value === "string" && !["timestamp", "startedAt", "type", "reason", "method", "call", "id"].includes(key) ? filter(value) : value);
      appendFileSync(cfg.events, `${line}\n`, { mode: 0o600 });
    };
    try {
      const body = await readBody(req, maxBytes, signal);
      const described = describeRequest(method, path, body, cfg.ignore, dimensions, credentialField, secrets);
      request = described.request;
      const conditional = Object.keys(req.headers).some((name) => name === "range" || name.startsWith("if-"));
      const allowsReplay = !conditional && ![...tracked].some((name) => drop.has(name));
      const matchable = allowsReplay && !described.redacted;
      const base = baseKey(request);
      id = matchable ? variantKey(request) : hash(`unmatchable:${variantKey(request)}`);
      // The released filename still verifies the original request when its descriptive copy was
      // lossy. A normalized lookup is only safe when redaction leaves the request unchanged.
      const oldFile = allowsReplay && cfg.live !== "all" && !variantBases.has(base) && legacyFiles.size
        ? legacyFiles.get(fileOf("", legacyKey(method, path, body, cfg.ignore))) ?? (matchable ? legacy.get(base)?.file : undefined)
        : undefined;
      const sequence = oldFile ?? id;
      const nth = seen.get(sequence) ?? 0;
      seen.set(sequence, nth + 1);

      const modernFile = matchable ? (cfg.live === "all" ? carried.get(id) : variants.get(id)) : undefined;
      const file = modernFile ?? oldFile;
      const recorded = file && readRecording(file);
      if (recorded && eligible(recorded) && (file === oldFile ? recorded.request.headers === undefined : variantKey(recorded.request) === id)) {
        stats.replayed++;
        saveStats();
        // The n-th identical call gets the n-th recorded answer, or the last one (a retry after it).
        const answer = recorded.responses[Math.min(nth, recorded.responses.length - 1)] as Recorded;
        if (isSse(responseHeader(answer.headers, "content-type"))) {
          const frames = answer.frames ?? sseFrames([recordedBody(answer)]);
          res.writeHead(answer.status, answer.headers);
          res.flushHeaders();
          await pipeline(frames, res, { signal });
          return;
        }
        return send(res, answer);
      }

      const miss = (reason: string, why: string, type = "gespann_replay_miss") => {
        stats.missed++;
        if (type === "gespann_budget") stats.overBudget++;
        saveStats();
        if (cfg.misses) writeFileSync(join(cfg.misses, `${id.slice(0, 16)}-${nth}.json`), `${JSON.stringify({ ...request, why }, null, 1)}\n`, { mode: 0o600 });
        event("replay_miss", reason);
        refuse(res, type, `gespann has no recorded answer for ${method} ${eventRequest(request).path} (${cfg.name}, call ${id.slice(0, 12)}): ${why}`);
      };
      if (cfg.live === "none") return miss("live_disabled", "this run does not reach the real provider");
      if (!secret) return miss("no_key", "no key is stored for it");
      if (stats.live >= cfg.budget) return miss("budget_exhausted", `the run's budget of ${cfg.budget} real calls is spent`, "gespann_budget");
      if (cfg.live === "miss") event("replay_miss", "not_recorded");

      stats.live++;
      saveStats();
      const headers: Record<string, string> = {};
      for (const name of Object.keys(req.headers)) {
        const value = headerValue(req.headers, name);
        if (value !== undefined && !drop.has(name)) headers[name] = value;
      }
      headers["accept-encoding"] = "identity";
      headers[authHeader] = cfg.auth.toLowerCase() === "bearer" ? `Bearer ${secret}` : secret;
      const r = await fetch(target, { method, headers, signal, redirect: "manual", ...(["GET", "HEAD"].includes(method) ? {} : { body: new Uint8Array(body) }) });
      const authFailure = () => {
        event("auth_failure", "upstream_rejected_credentials", r.status);
        const status = r.status >= 400 ? r.status : 502;
        refuse(res, "gespann_upstream_auth", `${cfg.name} rejected the proxy's credentials. Check the service key and its permissions.`, status);
      };
      if (authStatus(r.status)) {
        authFailure();
        await r.body?.cancel();
        return;
      }
      const safeSecrets = escapedSecrets(secrets);
      const kept: Record<string, string> = {};
      const responseDrop = new Set([...TRANSFER, ...credentialHeaders, ...connectionHeaders(r.headers.get("connection"))]);
      r.headers.forEach((v, k) => {
        if (!responseDrop.has(k) && !credentialField(k)) kept[k] = redact(v, safeSecrets);
      });
      const chunks = responseChunks(r.body, maxBytes);
      const canRecord = cfg.write !== undefined && r.status < 500 && r.status !== 429 && matchable
        && !partialOrConditional(r.status, r.headers.get("content-range"), r.headers.get("content-type"))
        && tracksVary(r.headers.get("vary"), known);
      if (isSse(r.headers.get("content-type"))) {
        const frames: string[] = [];
        let save = canRecord;
        let reportedAuth = false;
        async function* stream() {
          for await (const frame of sseFrames(chunks)) {
            const info = inspectAnswer(sseData(frame), credentialField);
            if (info.auth && !reportedAuth) {
              event("auth_failure", "upstream_stream_rejected_credentials", r.status);
              reportedAuth = true;
            }
            if (info.auth || info.credentials) save = false;
            const clean = redact(frame, safeSecrets);
            if (save) frames.push(clean);
            else frames.length = 0;
            yield clean;
          }
          if (save) record(id, nth, request, { status: r.status, headers: kept, frames }, outputFilter(secrets));
        }
        res.writeHead(r.status, kept);
        res.flushHeaders();
        await pipeline(stream(), res, { signal });
        return;
      }
      const parts: Buffer[] = [];
      for await (const chunk of chunks) parts.push(chunk);
      const raw = Buffer.concat(parts);
      const info = inspectAnswer(raw.toString("utf8"), credentialField);
      if (info.auth) return authFailure();
      const answer = { status: r.status, headers: kept, ...bodyOf(redactBytes(raw, safeSecrets)) };
      if (canRecord && !info.credentials) record(id, nth, request, answer, outputFilter(secrets));
      send(res, answer);
    } catch (err) {
      if (err instanceof Oversize) {
        event("oversize", `${err.part}_too_large`);
        if (!res.headersSent && !res.destroyed) {
          if (err.part === "request") res.setHeader("connection", "close");
          refuse(res, "gespann_oversize", `${cfg.name}'s ${err.part} exceeds ${maxBytes} bytes.`);
        }
      } else if (deadline.aborted) {
        event("timeout", "deadline_exceeded");
        if (!res.headersSent && !res.destroyed) {
          if (!req.complete) res.setHeader("connection", "close");
          refuse(res, "gespann_timeout", `${cfg.name}'s call exceeded ${timeoutMs} ms.`, 504);
        }
      } else if (!res.headersSent && !res.destroyed) {
        refuse(res, "gespann_upstream", `${cfg.name} did not answer.`, 502);
      }
      if (res.headersSent && !res.writableEnded) res.destroy();
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) refuse(res, "gespann_proxy", "the recording proxy could not handle the request");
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
