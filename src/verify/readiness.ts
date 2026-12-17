import { createConnection } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

/** Why the copy could not reach the tester. Kept with prepare and finish for repair to consume. */
export interface PrepareFailure {
  stage: "setup" | "readiness";
  name: string;
  url?: string;
  code: "step-failed" | "invalid-url" | "redirect" | "http-status" | "unreachable" | "timeout" | "service-exited" | "simulator" | "validation";
  reason: string;
  logTail?: string;
}

export const READINESS_MS = 30_000;

export function httpUrl(value: string, base?: URL): URL | undefined {
  try {
    if (!base && (!/^https?:\/\//i.test(value) || /\s/.test(value))) return undefined;
    const url = new URL(value, base);
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) return url;
  } catch {
    // The caller reports which field or redirect supplied the invalid URL.
  }
  return undefined;
}

export function tcpUrl(value: string): URL | undefined {
  if (!/^(?:tcp|wss?):\/\//i.test(value) || /\s/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (!url.hostname || url.username || url.password) return undefined;
    if (url.protocol === "tcp:" && (!Number(url.port) || (url.pathname && url.pathname !== "/") || url.search || url.hash)) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

export function probeUrl(url: URL): string {
  // A location may contain a short-lived sign-in token. Keep the failing origin and path.
  return url.protocol === "tcp:" ? `tcp://${url.host}` : url.origin + url.pathname;
}

type ProbeFailure = Pick<PrepareFailure, "url" | "code" | "reason">;
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const GATEWAY_ERROR = new Set([502, 503, 504]);

export type ProbeMode = "entry" | "health" | "setup";

async function httpAttempt(entry: URL, origins: ReadonlySet<string>, signal: AbortSignal, mode: ProbeMode): Promise<ProbeFailure | undefined> {
  let target = entry;
  for (let hops = 0; ; hops++) {
    let response: Response;
    const url = probeUrl(target);
    try {
      response = await fetch(target, { redirect: "manual", signal });
    } catch (error) {
      return transportFailure(target, signal, error);
    }
    void response.body?.cancel().catch(() => {});
    // Only explicit health probes follow redirects. An entry redirect may be a sign-in page.
    const status = response.status;
    if (response.ok || (mode === "entry" && !GATEWAY_ERROR.has(status)) || (mode === "setup" && status >= 300 && status < 400)) return undefined;
    if (mode !== "health" || !REDIRECT.has(status)) return { url, code: "http-status", reason: `HTTP ${status}` };

    const location = response.headers.get("location");
    const next = location ? httpUrl(location, target) : undefined;
    if (!next) return { url, code: "redirect", reason: "redirect has no valid HTTP(S) Location" };
    if (!origins.has(next.origin)) return { url, code: "redirect", reason: `redirect to undeclared origin ${next.origin}` };
    if (hops >= 5) return { url, code: "redirect", reason: "more than five redirects" };
    target = next;
  }
}

async function tcpAttempt(url: URL, signal: AbortSignal): Promise<ProbeFailure | undefined> {
  try {
    await new Promise<void>((resolve, reject) => {
      const port = Number(url.port || (url.protocol === "wss:" ? 443 : 80));
      const socket = createConnection({ host: url.hostname.replace(/^\[|\]$/g, ""), port, signal });
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
    });
    return undefined;
  } catch (error) {
    return transportFailure(url, signal, error);
  }
}

function transportFailure(url: URL, signal: AbortSignal, error: unknown): ProbeFailure {
  const err = error as { code?: string; cause?: { code?: string } } | null;
  const code = err?.cause?.code ?? err?.code;
  return signal.aborted
    ? { url: probeUrl(url), code: "timeout", reason: "timed out waiting for an answer" }
    : { url: probeUrl(url), code: "unreachable", reason: code ? `connection failed (${code})` : "connection failed" };
}

/** Retry a stalled GET without taking away the first request's chance to finish. */
async function firstEntryAttempt(attempt: (signal: AbortSignal) => Promise<ProbeFailure | undefined>, signal: AbortSignal, wait: number): Promise<ProbeFailure | undefined> {
  const delayed = new AbortController();
  const requests = new AbortController();
  const requestSignal = AbortSignal.any([signal, requests.signal]);
  const first = attempt(requestSignal);
  const slow = Symbol("slow");
  try {
    const result = await Promise.race([
      first,
      sleep(wait, slow, { signal: delayed.signal }).catch(() => undefined),
    ]);
    if (result !== slow) return result;
    const second = attempt(requestSignal);
    return await Promise.race([
      first.then((failure) => failure ? second : undefined),
      second.then((failure) => failure ? first : undefined),
    ]);
  } finally {
    delayed.abort();
    requests.abort();
  }
}

/** Give a cold response the full remaining time. Retry quick transport and health failures in that same budget. */
export async function probe(entry: URL, origins: ReadonlySet<string>, deadline: number, mode: ProbeMode): Promise<ProbeFailure | undefined> {
  const tcp = entry.protocol !== "http:" && entry.protocol !== "https:";
  const method = tcp ? "TCP connect" : "HTTP GET";
  let failure: ProbeFailure = { url: probeUrl(entry), code: "timeout", reason: "readiness deadline expired before the probe could start" };
  let attempts = 0;
  while (performance.now() < deadline) {
    const remaining = deadline - performance.now();
    const signal = AbortSignal.timeout(Math.max(1, Math.ceil(remaining)));
    const attempt = (requestSignal: AbortSignal) => {
      attempts++;
      return tcp ? tcpAttempt(entry, requestSignal) : httpAttempt(entry, origins, requestSignal, mode);
    };
    const result = !tcp && mode !== "health" && attempts === 0 && remaining >= 1000
      ? await firstEntryAttempt(attempt, signal, Math.min(5000, remaining / 2))
      : await attempt(signal);
    if (!result) return undefined;
    failure = result;
    if (result.code === "redirect" || (result.code === "http-status" && !/^HTTP (429|5\d\d)$/.test(result.reason))) break;
    if (deadline - performance.now() <= 250) break;
    await sleep(250);
  }
  return { ...failure, reason: `${method} (${attempts} attempt${attempts === 1 ? "" : "s"}): ${failure.reason}` };
}
