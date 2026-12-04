import type { SandboxPlace, SandboxPlacement, Settings } from "./api.ts";

/** Every place Settings shows for an account. */
const placements = (d: Settings) => [d.codex.sandbox, d.openrouter.sandbox, ...d.keyAgents.map((a) => a.sandbox)];

/** Some place rests on the orchestrator's heartbeat: Settings refreshes it, and drops it once it runs out. */
export const placementLive = (d: Settings) => placements(d).some((p) => p?.expiresIn !== undefined);

/**
 * `d` as of `now`, for an answer whose request was sent at `sent` (both on the page's monotonic clock,
 * `performance.now()`): a place whose heartbeat ran out since says the installation has not said, also
 * while no new answer arrives (the server gone, the network down). Counting from the request's start
 * charges the time the answer spent on the way to its lifetime, so a slow answer never lengthens it.
 */
export function withoutExpired(d: Settings, sent: number, now: number): Settings {
  const fresh = (p: SandboxPlacement | undefined): SandboxPlacement | undefined => (p?.expiresIn !== undefined && now >= sent + p.expiresIn ? { place: "unknown", platforms: [] } : p);
  return {
    ...d,
    codex: { ...d.codex, sandbox: fresh(d.codex.sandbox) },
    openrouter: { ...d.openrouter, sandbox: fresh(d.openrouter.sandbox) },
    keyAgents: d.keyAgents.map((a) => ({ ...a, sandbox: fresh(a.sandbox) })),
  };
}

const PLATFORM = { linux: "Linux", macos: "macOS" } as const;

/** What Settings says about a stored account before anything on where it goes (servers without placement). */
export const KEPT = "Kept encrypted and put into a sandbox only while a job runs.";

/**
 * What this installation is configured to do with an account during a test, said as configuration: a
 * run's own log records what actually went into its sandbox.
 */
export function sandboxNote(s: SandboxPlacement | undefined, what: string): string {
  if (!s) return "";
  const on = (place: SandboxPlace) => s.platforms.filter((p) => p.place === place).map((p) => PLATFORM[p.platform]).join(" and ");
  switch (s.place) {
    case "keyless":
      return "This endpoint uses no key.";
    case "out":
      return `This installation keeps ${what} out of project sandboxes: a test gets a token that works only for its own model calls while it runs.`;
    case "in":
      return `This installation puts ${what} into the project sandbox during a test, where code in the pull request can read it.`;
    case "mixed":
      return `This installation keeps ${what} out of ${on("out")} sandboxes. In ${on("in")} sandboxes it goes in during a test, where code in the pull request can read it.`;
    default:
      return `This installation has not said whether it keeps ${what} out of project sandboxes.`;
  }
}

/**
 * The account's whole sentence: "Kept encrypted.", then `extra`, then where it is during a test. Only a
 * server that says nothing about placement gets the older `KEPT`, which says it goes into a sandbox.
 */
export const keptNote = (s: SandboxPlacement | undefined, what: string, extra = "") => [s ? "Kept encrypted." : KEPT, extra, sandboxNote(s, what)].filter(Boolean).join(" ");
