import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sizeOfFile } from "../verify/sizes.ts";
import { proofGroups, type ProofEntry, type ProofManifest } from "../verify/proof.ts";
import type { Judged } from "../verify/verdict.ts";
import type { Db } from "./db.ts";

/** Match original identities first. Only a successfully transferred entry can supply a URL. */
export function judgeProof(input: Judged, manifest: ProofManifest): Judged {
  const judged = structuredClone(input);
  judged.proofManifest = manifest;
  if (!judged.verdict) return judged;
  const entries = new Map(manifest.entries.filter((e) => !e.first).map((e) => [e.path, e]));
  judged.cuts = manifest.entries.flatMap((e) => {
    const cut = sizeOfFile(e.path);
    const from = cut && entries.get(cut.from)?.published;
    return cut && from && e.published && !e.first ? [{ from, id: cut.id, file: e.published }] : [];
  });
  const missing = new Set<string>();
  const attachments = new Map<string, string>();
  for (const group of proofGroups(judged.verdict)) {
    if (!group.proof) continue;
    group.proof = group.proof.flatMap((path) => {
      const entry = entries.get(path);
      if (entry?.published && !entry.reason && (entry.role === "proof" || path === "verdict.json")) {
        if (!/\.(png|jpe?g|gif|webp)$/i.test(entry.published)) attachments.set(path, entry.published);
        return [entry.published];
      }
      if (path !== "verdict.json") missing.add(`Missing proof "${path}": ${entry?.reason ?? (entry ? "not collected as proof" : "absent from the collection manifest")}.`);
      return [];
    });
  }
  if (attachments.size) judged.attachments = [...attachments].map(([path, file]) => ({ path, file }));
  // Lost after the sandbox judged the verdict: the verdict stands, the gap is shown. Proof already missing then
  // made a PASS BLOCKED in `finish` and is named in `problems`; it is not repeated.
  const named = (w: string) => judged.problems.some((p) => p.startsWith(w.slice(0, w.indexOf(":") + 1)));
  const warnings = [...missing].filter((w) => !named(w));
  if (warnings.length) judged.proofWarnings = [...new Set([...(judged.proofWarnings ?? []), ...warnings])];
  return judged;
}

type Held = Judged & { proofPending?: true; proofChecked?: true };

function sameBytes(file: string, entry: ProofEntry): boolean {
  if (entry.size === undefined || !entry.sha256) return false;
  try {
    const stat = lstatSync(file);
    return stat.isFile() && stat.size === entry.size && createHash("sha256").update(readFileSync(file)).digest("hex") === entry.sha256;
  } catch {
    return false;
  }
}

/**
 * A worker without manifest collection saved this PASS (the database trigger `hold_uncollected_proof` holds it as
 * BLOCKED). It stays PASS only when every cited file is one the server holds, with the bytes the runner listed.
 * Runs before anything reads the run for the gate, check, comment or API. Returns true when it saved a result.
 */
export function settleProof(db: Db, dataDir: string, id: number): boolean {
  const run = db.run_(id);
  if (!run?.verdict || run.status !== "done" || !run.verdict.includes('"proofPending"')) return false;
  const judged = JSON.parse(run.verdict) as Held;
  if (!judged.proofPending || !judged.verdict) return false;
  const files = new Set(JSON.parse(run.files) as string[]);
  const entries = new Map((judged.proofManifest?.entries ?? []).filter((e) => !e.first).map((e) => [e.path, e]));
  const dir = join(dataDir, "runs", String(run.id));
  const missing = new Set<string>();
  for (const group of proofGroups(judged.verdict)) {
    for (const path of group.proof ?? []) {
      if (path === "verdict.json") continue;
      const entry = entries.get(path);
      const why = !entry ? "absent from the collection manifest"
        : entry.reason ?? (!/^[A-Za-z0-9._-]+$/.test(path) || !files.has(path) ? "this orchestrator did not copy it to the server; upgrade the orchestrator"
          : sameBytes(join(dir, path), entry) ? null : "the server's copy does not match the tested file");
      if (why) missing.add(`Missing proof "${path}": ${why}.`);
    }
  }
  delete judged.proofPending;
  judged.proofChecked = true;
  const outcome = missing.size ? "BLOCKED" : "PASS";
  // The hold saved BLOCKED in place of the tester's PASS.
  judged.outcome = judged.verdict.verdict = outcome;
  if (missing.size) judged.problems = [...new Set([...judged.problems, ...missing])];
  const saved = db.settleProof(run.id, run.verdict, outcome, JSON.stringify(judged));
  // The downloadable verdict.json says what the run says.
  if (saved && missing.size && files.has("verdict.json")) {
    try { writeFileSync(join(dir, "verdict.json"), JSON.stringify(judged.verdict, null, 2) + "\n"); } catch { /* the run's verdict is saved */ }
  }
  return saved;
}
