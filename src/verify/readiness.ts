/** Why the copy could not reach the tester. Kept with prepare and finish for repair to consume. */
export interface PrepareFailure {
  stage: "readiness";
  name: string;
  url?: string;
  code: "invalid-url" | "redirect" | "http-status" | "unreachable" | "timeout" | "service-exited" | "simulator";
  reason: string;
  logTail?: string;
}

export const READINESS_MS = 5_000;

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

export function probeUrl(url: URL): string {
  // A location may contain a short-lived sign-in token. Keep the failing origin and path.
  return url.origin + url.pathname;
}

type HttpFailure = Pick<PrepareFailure, "url" | "code" | "reason">;
const REDIRECT = new Set([301, 302, 303, 307, 308]);

/** Retry transient startup failures within the shared deadline. Check the origin before each request. */
export async function probeHttp(entry: URL, origins: ReadonlySet<string>, deadline: number): Promise<HttpFailure | undefined> {
  let failure: HttpFailure = { url: probeUrl(entry), code: "timeout", reason: "readiness check timed out" };
  while (performance.now() < deadline) {
    const signal = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())));
    let target = entry;
    for (let hops = 0; ; hops++) {
      let response: Response;
      try {
        response = await fetch(target, { redirect: "manual", signal });
      } catch (error) {
        const code = (error as { cause?: { code?: string } } | null)?.cause?.code;
        failure = signal.aborted
          ? { url: probeUrl(target), code: "timeout", reason: "HTTP request timed out" }
          : { url: probeUrl(target), code: "unreachable", reason: code ? `connection failed (${code})` : "connection failed" };
        break;
      }
      const url = probeUrl(target);
      void response.body?.cancel().catch(() => {});
      if (response.ok) {
        return performance.now() < deadline ? undefined : { url, code: "timeout", reason: "HTTP request timed out" };
      }
      if (!REDIRECT.has(response.status)) {
        failure = { url, code: "http-status", reason: `HTTP ${response.status}` };
        if (response.status < 500 && response.status !== 429) return failure;
        break;
      }
      const location = response.headers.get("location");
      const next = location ? httpUrl(location, target) : undefined;
      if (!next) return { url, code: "redirect", reason: "redirect has no valid HTTP(S) Location" };
      if (!origins.has(next.origin)) return { url, code: "redirect", reason: `redirect to undeclared origin ${next.origin}` };
      if (hops >= 5) return { url, code: "redirect", reason: "more than five redirects" };
      target = next;
    }

    const wait = deadline - performance.now();
    // Start the next attempt only when it has some time to answer. The last observed error is more
    // useful than replacing it with a timeout from a request sent on the deadline.
    if (wait <= 100) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  return failure;
}
