import assert from "node:assert/strict";
import { test } from "node:test";
import { BeatWatch, PRESENT_MS, sandboxPlacement, type OrchestratorState } from "../src/server/internal.ts";
import type { Settings } from "../web/src/api.ts";
import { keptNote, placementLive, withoutExpired } from "../web/src/placement.ts";

const wall = Date.parse("2026-12-03T12:00:00Z");
const state = (beatOffsetMs = 0, extra: Partial<OrchestratorState> = {}): OrchestratorState =>
  ({
    kind: "docker",
    parallel: 2,
    why: "",
    instance: "i",
    beat: new Date(wall + beatOffsetMs).toISOString(),
    relayVersion: 1,
    endpointKey: false,
    providers: [{ spec: "docker", kind: "docker", platform: "linux", parallel: 2, why: "", logins: [], default: true, relay: true }],
    ...extra,
  }) as OrchestratorState;

const row = (s: OrchestratorState, stamp = String(s.beat)) => ({ instance: s.instance, value: JSON.stringify(s), stamp, latest: 1 });
const one = (state: OrchestratorState, written: number | undefined) => [{ state, written }];

test("an endpoint without a key is promised only while the heartbeat is current by the server's clock", () => {
  // Written 1 s ago by the server's clock.
  assert.deepEqual(sandboxPlacement(one(state(), 9_000), "tester", "endpoint", 10_000), { place: "keyless", platforms: [], expiresIn: PRESENT_MS - 1_000 });
  // One millisecond past the heartbeat's life: a restarted worker may need a key now.
  assert.equal(sandboxPlacement(one(state(), 0), "tester", "endpoint", PRESENT_MS).place, "unknown");
  assert.equal(sandboxPlacement(one(state(), undefined), "tester", "endpoint", 10_000).place, "unknown", "the server cannot tell when it was written");
  assert.equal(sandboxPlacement([], "tester", "endpoint", 10_000).place, "unknown");
  assert.equal(sandboxPlacement(one(state(0, { relayVersion: undefined }), 9_000), "tester", "endpoint", 10_000).place, "unknown");
  // With a key, the endpoint is relayed like an API key.
  assert.equal(sandboxPlacement(one(state(0, { endpointKey: true }), 9_000), "tester", "endpoint", 10_000).place, "out");
});

test("the worker's own clock neither lengthens nor shortens the promise", () => {
  for (const skew of [5 * 60_000, -5 * 60_000, 0]) {
    const w = new BeatWatch();
    w.look([row(state(-1))], 1_000);
    const raw = row(state(skew));
    // The new heartbeat appears between the look at 1 s and the one at 3 s.
    const at = (now: number) => sandboxPlacement(w.look([raw], now).present, "tester", "key", now);
    assert.equal(at(3_000).place, "out", `skew ${skew}`);
    assert.equal(at(3_000).expiresIn, PRESENT_MS - 2_000, `skew ${skew}: counted from the look before it appeared`);
    // No newer heartbeat: the promise ends at most PRESENT_MS after the heartbeat was written.
    assert.equal(at(1_000 + PRESENT_MS - 1).place, "out", `skew ${skew}`);
    assert.equal(at(1_000 + PRESENT_MS).place, "unknown", `skew ${skew}`);
  }
});

test("a server that just started promises nothing until the next heartbeat", () => {
  const w = new BeatWatch();
  const old = row(state());
  const first = w.look([old], 50_000).present;
  assert.equal(first[0]?.written, undefined, "written at some time before this server looked: unknown");
  assert.equal(sandboxPlacement(first, "tester", "key", 50_000).place, "unknown");
  const next = row(state(), "another publication with the same worker timestamp");
  const fresh = w.look([next], 52_000).present;
  assert.equal(fresh[0]?.written, 50_000);
  assert.equal(sandboxPlacement(fresh, "tester", "key", 52_000).place, "out");

  const restarted = new BeatWatch();
  const legacy = { ...row(state(0, { instance: "older-worker", relayVersion: undefined })), latest: 0 };
  restarted.look([legacy, old], 100_000);
  restarted.look([legacy, next], 102_000);
  assert.equal(sandboxPlacement(restarted.look([legacy, next], 159_999).present, "tester", "key", 159_999).place, "unknown");
  const later = restarted.look([legacy, row(state(60_000))], 160_000);
  assert.deepEqual(later.expired, [legacy]);
  assert.equal(sandboxPlacement(later.present, "tester", "key", 160_000).place, "out");
});

test("every place that rests on the heartbeat says until when; a sign-in's does not", () => {
  assert.equal(sandboxPlacement(one(state(), 0), "tester", "key", 20_000).expiresIn, PRESENT_MS - 20_000);
  const signIn = sandboxPlacement(one(state(), 0), "tester", "other", 20_000);
  assert.equal(signIn.place, "in");
  assert.equal(signIn.expiresIn, undefined);
});

test("a page counts the promise from when it asked, also for an answer that arrives late", () => {
  const out = { place: "out" as const, platforms: [{ platform: "linux" as const, place: "out" as const }], expiresIn: 30_000 };
  const answer = {
    codex: { sandbox: { place: "keyless", platforms: [], expiresIn: 30_000 } },
    openrouter: { sandbox: out },
    keyAgents: [{ id: "grok", sandbox: out }, { id: "claude", sandbox: { place: "in", platforms: [] } }],
  } as unknown as Settings;
  const sent = 1_000;
  assert.equal(placementLive(answer), true, "the page keeps asking while it shows such a promise");
  assert.equal(withoutExpired(answer, sent, sent + 29_999).openrouter.sandbox?.place, "out");
  const later = withoutExpired(answer, sent, sent + 30_000);
  assert.equal(later.openrouter.sandbox?.place, "unknown");
  assert.equal(later.codex.sandbox?.place, "unknown");
  assert.equal(later.keyAgents[0]?.sandbox?.place, "unknown");
  assert.equal(later.keyAgents[1]?.sandbox?.place, "in", "a sign-in that goes in anyway stays as it was");
  // The answer took 31 s on the way: it arrives expired and is never shown as a promise.
  assert.equal(withoutExpired(answer, sent, sent + 31_000).openrouter.sandbox?.place, "unknown");
});

test("an account's sentence never says it goes in and that the installation has not said", () => {
  const unknown = { place: "unknown" as const, platforms: [] };
  assert.equal(keptNote(unknown, "this key"), "Kept encrypted. This installation has not said whether it keeps this key out of project sandboxes.");
  assert.equal(
    keptNote(unknown, "this key", "Handed to the agent outside the commands it runs."),
    "Kept encrypted. Handed to the agent outside the commands it runs. This installation has not said whether it keeps this key out of project sandboxes.",
  );
  assert.equal(
    keptNote({ place: "out", platforms: [{ platform: "linux", place: "out" }], expiresIn: 1 }, "this key"),
    "Kept encrypted. This installation keeps this key out of project sandboxes: a test gets a token that works only for its own model calls while it runs.",
  );
  assert.equal(
    keptNote({ place: "mixed", platforms: [{ platform: "linux", place: "out" }, { platform: "macos", place: "in" }] }, "this key"),
    "Kept encrypted. This installation keeps this key out of Linux sandboxes. In macOS sandboxes it goes in during a test, where code in the pull request can read it.",
  );
  assert.equal(keptNote({ place: "in", platforms: [] }, "this sign-in"), "Kept encrypted. This installation puts this sign-in into the project sandbox during a test, where code in the pull request can read it.");
  // Once a promise ran out on an open page, the same whole sentence as unknown.
  const expired = withoutExpired({ codex: {}, openrouter: { sandbox: { place: "out", platforms: [], expiresIn: 10 } }, keyAgents: [] } as unknown as Settings, 0, 10);
  assert.equal(keptNote(expired.openrouter.sandbox, "this key"), "Kept encrypted. This installation has not said whether it keeps this key out of project sandboxes.");
  // A server that says nothing about placement: the sentence from before.
  assert.equal(keptNote(undefined, "this key"), "Kept encrypted and put into a sandbox only while a job runs.");
});
