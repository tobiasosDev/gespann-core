import assert from "node:assert/strict";
import { test } from "node:test";
import { PRESENT_MS, sandboxPlacement, type OrchestratorState } from "../src/server/internal.ts";
import type { Settings } from "../web/src/api.ts";
import { placementLive, withoutExpired } from "../web/src/placement.ts";

const now = Date.parse("2026-12-03T12:00:00Z");
const state = (ageMs: number, extra: Partial<OrchestratorState> = {}): OrchestratorState =>
  ({
    kind: "docker",
    parallel: 2,
    why: "",
    instance: "i",
    beat: new Date(now - ageMs).toISOString(),
    relayVersion: 1,
    endpointKey: false,
    providers: [{ spec: "docker", kind: "docker", platform: "linux", parallel: 2, why: "", logins: [], default: true, relay: true }],
    ...extra,
  }) as OrchestratorState;

test("an endpoint without a key is promised only while the orchestrator's heartbeat is current", () => {
  assert.deepEqual(sandboxPlacement(state(1_000), "tester", "endpoint", now), { place: "keyless", platforms: [], expiresIn: PRESENT_MS - 1_000 });
  // One millisecond past the heartbeat's life: a restarted worker may need a key now.
  assert.equal(sandboxPlacement(state(PRESENT_MS + 1), "tester", "endpoint", now).place, "unknown");
  assert.equal(sandboxPlacement(null, "tester", "endpoint", now).place, "unknown");
  assert.equal(sandboxPlacement(state(1_000, { relayVersion: undefined }), "tester", "endpoint", now).place, "unknown");
  // With a key, the endpoint is relayed like an API key.
  assert.equal(sandboxPlacement(state(1_000, { endpointKey: true }), "tester", "endpoint", now).place, "out");
});

test("every place that rests on the heartbeat says until when; a sign-in's does not", () => {
  assert.equal(sandboxPlacement(state(20_000), "tester", "key", now).expiresIn, PRESENT_MS - 20_000);
  assert.equal(sandboxPlacement(state(PRESENT_MS + 1), "tester", "key", now).place, "unknown");
  const signIn = sandboxPlacement(state(20_000), "tester", "other", now);
  assert.equal(signIn.place, "in");
  assert.equal(signIn.expiresIn, undefined);
});

test("a page left open stops promising protection once the heartbeat it showed runs out", () => {
  const out = { place: "out" as const, platforms: [{ platform: "linux" as const, place: "out" as const }], expiresIn: 30_000 };
  const answer = {
    codex: { sandbox: { place: "keyless", platforms: [], expiresIn: 30_000 } },
    openrouter: { sandbox: out },
    keyAgents: [{ id: "grok", sandbox: out }, { id: "claude", sandbox: { place: "in", platforms: [] } }],
  } as unknown as Settings;
  const at = 1_000_000;
  assert.equal(placementLive(answer), true, "the page keeps asking while it shows such a promise");
  assert.equal(withoutExpired(answer, at, at + 29_999).openrouter.sandbox?.place, "out");
  const later = withoutExpired(answer, at, at + 30_000);
  assert.equal(later.openrouter.sandbox?.place, "unknown");
  assert.equal(later.codex.sandbox?.place, "unknown");
  assert.equal(later.keyAgents[0]?.sandbox?.place, "unknown");
  assert.equal(later.keyAgents[1]?.sandbox?.place, "in", "a sign-in that goes in anyway stays as it was");
});
