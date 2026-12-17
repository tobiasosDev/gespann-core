import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A speed claim of a PR, measured: the same request sent a fixed number of times at low concurrency, once on
 * the copy of the PR and once on the copy of the base branch in the same sandbox. Not a load test: it only shows
 * whether the request a user waits on got faster or slower. The tester runs `gespann measure`; gespann compares
 * the two sides (`measure` in orchestrator/src/verify.rs).
 */
export const MEASURE_FILE = "measure.json";
export const EXPECTS = ["faster", "not_slower"] as const;
export type Expect = (typeof EXPECTS)[number];
export const REQUESTS = { min: 10, max: 300, default: 100 };
export const CONCURRENCY = { min: 1, max: 16, default: 4 };
const WARMUP = 5;
const TIMEOUT_MS = 30_000;

/** One side's numbers. Header values are never stored: they may hold the copy's session. */
export interface Measured {
  what: string;
  expect: Expect;
  method: string;
  url: string;
  /** The URL's path and query: the base copy may run under another origin. */
  path: string;
  headers: string[];
  data?: string;
  requests: number;
  concurrency: number;
  /** Milliseconds, nearest rank. */
  p50: number;
  p99: number;
  /** Answers with a 2xx status whose body arrived: a redirect to a sign-in page is no answer. */
  ok: number;
  total: number;
  statuses: Record<string, number>;
  /** The request went to another address than the copy's own (a separate API service); added by `finish`. */
  otherOrigin?: boolean;
}

export interface MeasureInput {
  out: string;
  url: string;
  what: string;
  expect: Expect;
  method: string;
  headers: [string, string][];
  data?: string;
  requests: number;
  concurrency: number;
}

/** The nearest-rank percentile of sorted durations, to 0.1 ms. */
export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[i] as number) * 10) / 10;
}

/** `gespann measure` arguments. `-H`/`--header` may repeat, so this does not use the CLI's flag parser. */
export function parseMeasureArgs(argv: string[]): MeasureInput {
  const flags: Record<string, string> = {};
  const headers: [string, string][] = [];
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "-H" || a === "--header") {
      const h = value();
      const colon = h.indexOf(":");
      if (colon < 1) throw new Error(`header "${h}" is not "Name: value"`);
      headers.push([h.slice(0, colon).trim(), h.slice(colon + 1).trim()]);
    } else if (a.startsWith("--")) flags[a.slice(2)] = value();
    else if (a === "-n") flags.requests = value();
    else if (a === "-c") flags.concurrency = value();
    else rest.push(a);
  }
  const usage = `usage: gespann measure <out dir> --url <url> --what "<the request a user waits on>" --expect ${EXPECTS.join("|")} [--method GET] [-H "Name: value"]... [--data body] [-n ${REQUESTS.default}] [-c ${CONCURRENCY.default}]`;
  const out = rest[0];
  const url = flags.url ?? rest[1];
  if (!out || !url || !flags.what?.trim() || rest.length > 2) throw new Error(usage);
  try {
    if (!/^https?:$/.test(new URL(url).protocol)) throw new Error();
  } catch {
    throw new Error(`--url ${url} is not an http(s) address`);
  }
  const expect = flags.expect ?? "";
  if (!(EXPECTS as readonly string[]).includes(expect)) throw new Error(`--expect must be ${EXPECTS.join(" or ")}`);
  const int = (name: string, b: { min: number; max: number; default: number }) => {
    const v = flags[name] === undefined ? b.default : Number(flags[name]);
    if (!Number.isInteger(v) || v < b.min || v > b.max) throw new Error(`--${name} must be a whole number from ${b.min} to ${b.max}`);
    return v;
  };
  return {
    out,
    url,
    what: flags.what.trim().slice(0, 120),
    expect: expect as Expect,
    method: (flags.method ?? (flags.data === undefined ? "GET" : "POST")).toUpperCase(),
    headers,
    ...(flags.data === undefined ? {} : { data: flags.data }),
    requests: int("requests", REQUESTS),
    concurrency: int("concurrency", CONCURRENCY),
  };
}

type Send = () => Promise<{ ok: boolean; status: string }>;

/** Sends `total` requests, `concurrency` at a time; each duration runs from the send to the end of the body. */
export async function sample(send: Send, total: number, concurrency: number, now = () => performance.now()): Promise<{ durations: number[]; ok: number; statuses: Record<string, number> }> {
  const durations: number[] = [];
  const statuses: Record<string, number> = {};
  let ok = 0;
  let next = 0;
  const lane = async () => {
    while (next < total) {
      next++;
      const start = now();
      const r = await send();
      durations.push(now() - start);
      statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      if (r.ok) ok++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, lane));
  return { durations: durations.sort((a, b) => a - b), ok, statuses };
}

function sender(m: MeasureInput): Send {
  return async () => {
    try {
      const res = await fetch(m.url, { method: m.method, headers: m.headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), ...(m.data === undefined ? {} : { body: m.data }) });
      await res.arrayBuffer();
      return { ok: res.status >= 200 && res.status < 300, status: String(res.status) };
    } catch (e) {
      return { ok: false, status: e instanceof Error && e.name === "TimeoutError" ? "timeout" : "error" };
    }
  };
}

/** Measures one side and writes `measure.json` to the out dir; a warm-up of a few requests is not counted. */
export async function measure(m: MeasureInput, send: Send = sender(m)): Promise<Measured> {
  for (let i = 0; i < Math.min(WARMUP, m.requests); i++) await send();
  const s = await sample(send, m.requests, m.concurrency);
  const u = new URL(m.url);
  const result: Measured = {
    what: m.what,
    expect: m.expect,
    method: m.method,
    url: m.url,
    path: `${u.pathname}${u.search}`,
    headers: m.headers.map(([name]) => name),
    ...(m.data === undefined ? {} : { data: m.data }),
    requests: m.requests,
    concurrency: m.concurrency,
    p50: percentile(s.durations, 50),
    p99: percentile(s.durations, 99),
    ok: s.ok,
    total: m.requests,
    statuses: s.statuses,
  };
  mkdirSync(m.out, { recursive: true });
  writeFileSync(join(m.out, MEASURE_FILE), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** The out dir's `measure.json` when the tester measured, checked; undefined when there is none or it is not ours. */
export function readMeasured(out: string): Measured | undefined {
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(join(out, MEASURE_FILE), "utf8"));
  } catch {
    return undefined;
  }
  if (!v || typeof v !== "object") return undefined;
  const m = v as Record<string, unknown>;
  if (typeof m.what !== "string" || !(EXPECTS as readonly string[]).includes(String(m.expect)) || typeof m.method !== "string" || typeof m.url !== "string" || typeof m.path !== "string") return undefined;
  if (![m.p50, m.p99, m.ok, m.total, m.requests, m.concurrency].every(num) || (m.ok as number) > (m.total as number)) return undefined;
  const headers = Array.isArray(m.headers) ? m.headers.filter((h): h is string => typeof h === "string") : [];
  const statuses = m.statuses && typeof m.statuses === "object" ? Object.fromEntries(Object.entries(m.statuses).filter(([, n]) => num(n))) as Record<string, number> : {};
  return {
    what: m.what, expect: m.expect as Expect, method: m.method, url: m.url, path: m.path, headers,
    ...(typeof m.data === "string" ? { data: m.data } : {}),
    ...(m.otherOrigin === true ? { otherOrigin: true } : {}),
    requests: m.requests as number, concurrency: m.concurrency as number, p50: m.p50 as number, p99: m.p99 as number, ok: m.ok as number, total: m.total as number, statuses,
  };
}

/** What the tester reads after a measurement. */
export function measureLine(m: Measured): string {
  return `${m.method} ${m.path}: p50 ${m.p50} ms, p99 ${m.p99} ms; ${m.ok} of ${m.total} requests succeeded (${m.concurrency} at a time). Written to ${MEASURE_FILE}.`;
}
