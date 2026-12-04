import { matchesAny } from "../glob.ts";
import type { Access } from "./recipe.ts";
import type { AccessUse } from "./verdict.ts";
import type { ProxyConfig } from "./proxy.ts";

/**
 * The key protocol: the server serves the approved access policy and announces this number in a run's
 * context, the worker sends it as a header and writes `{ policy, keys }` for `prepare --keys`. The worker
 * reads this constant from the source of the runner it installs (orchestrator/src/runner.rs): a runner
 * without this file is older than the policy. The worker decides from that and the server's answer, never
 * from the sandbox; with an older part the run hands keys out as before and says so, and never stops
 * (docs/self-host.md#upgrading). Keep the line below as it is: the worker parses it.
 */
export const ACCESS_FORMAT = 2;
/** The header that carries ACCESS_FORMAT from the worker to the server. */
export const ACCESS_FORMAT_HEADER = "x-gespann-access-format";

/** The control plane's decisions for one run. Contains no key material. */
export interface AccessPolicy {
  access: Access[];
  uses: AccessUse[];
  grant: string[];
  instruction: string;
  /** Touched services tested as fakes because the policy withheld their stored keys. */
  withheld?: AccessUse[];
  /** Which access list applied and how it was approved, for the run log (access-policy.ts `sourceLabel`). */
  source?: string;
  notice?: string;
}

/** Why a fork PR runs every service as a fake. */
export const FORK_WHY = "the PR comes from a fork, which never gets the project's keys";

/**
 * Which services run for real: a key is stored and the PR changes a file of that service's code. Never
 * for a PR from a fork: its code would run next to the key.
 */
export function accessUses(access: Access[], keys: Record<string, string>, changed: string[] | null, fork = false): AccessUse[] {
  return access.map((a) => {
    const use = { name: a.name, about: a.about };
    if (fork) return { ...use, real: false, why: FORK_WHY };
    if (!keys[a.name]) return { ...use, real: false, why: "no key stored" };
    if (changed === null) return { ...use, real: false, why: "the PR's changed files could not be read" };
    const hits = changed.filter((f) => matchesAny(f, a.paths));
    if (!hits.length) return { ...use, real: false, why: "the PR does not change its code" };
    const shown = hits.slice(0, 3).join(", ");
    return { ...use, real: true, why: `the PR changes ${shown}${hits.length > 3 ? ` and ${hits.length - 3} more` : ""}` };
  });
}

/** What a service's proxy does in this run: every call real, only calls without a recording, or none. */
export function proxyMode(a: Access, use: AccessUse, keys: Record<string, string>, fork: boolean): ProxyConfig["live"] {
  if (!a.proxy || fork || !keys[a.name]) return "none";
  if (use.real) return "all";
  return a.proxy.live === "miss" ? "miss" : "none";
}
