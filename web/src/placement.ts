import type { SandboxPlacement, Settings } from "./api.ts";

/** Every place Settings shows for an account. */
const placements = (d: Settings) => [d.codex.sandbox, d.openrouter.sandbox, ...d.keyAgents.map((a) => a.sandbox)];

/** Some place rests on the orchestrator's heartbeat: Settings refreshes it, and drops it once it runs out. */
export const placementLive = (d: Settings) => placements(d).some((p) => p?.expiresIn !== undefined);

/**
 * `d` as of `now`, for an answer that arrived at `at`: a place whose heartbeat ran out since says the
 * installation has not said, also while no new answer arrives (the server gone, the network down).
 */
export function withoutExpired(d: Settings, at: number, now: number): Settings {
  const fresh = (p: SandboxPlacement | undefined): SandboxPlacement | undefined => (p?.expiresIn !== undefined && now >= at + p.expiresIn ? { place: "unknown", platforms: [] } : p);
  return {
    ...d,
    codex: { ...d.codex, sandbox: fresh(d.codex.sandbox) },
    openrouter: { ...d.openrouter, sandbox: fresh(d.openrouter.sandbox) },
    keyAgents: d.keyAgents.map((a) => ({ ...a, sandbox: fresh(a.sandbox) })),
  };
}
