import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sizeOfFile } from "../verify/sizes.ts";
import { proofGroups, type ProofEntry, type ProofManifest } from "../verify/proof.ts";
import { blockMissingProof, type Judged } from "../verify/verdict.ts";
import type { Db } from "./db.ts";

/** Match original identities first. Only a successfully transferred entry can supply a URL. */
export function judgeProof(input: Judged, manifest: ProofManifest): Judged {
  const judged = structuredClone(input);
  judged.proofManifest = manifest;
  if (!judged.verdict) return judged;
  const atFinish = new Map(input.proofManifest?.entries.filter(e => !e.first && e.role === "proof").map(e => [e.path, e]));
  const unshown = [...new Set(proofGroups(judged.verdict).flatMap(g => g.proof ?? []))].filter(path => atFinish.get(path)?.reason);
  if (judged.outcome === "PASS") blockMissingProof(judged, unshown.map(path => `Missing proof "${path}": ${atFinish.get(path)?.reason}.`), unshown);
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
      if (path !== "verdict.json" && !unshown.includes(path)) missing.add(`Missing proof "${path}": ${entry?.reason ?? (entry ? "not collected as proof" : "absent from the collection manifest")}.`);
      return [];
    });
  }
  if (attachments.size) judged.attachments = [...attachments].map(([path, file]) => ({ path, file }));
  if (missing.size) judged.proofWarnings = [...new Set([...(judged.proofWarnings ?? []), ...missing])];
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
 * BLOCKED). The sandbox record decides the verdict. The server checks its own bytes before publishing a link.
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
  const planned = judged.proofManifest;
  if (!planned) return false;
  const checked = new Map<string, ProofEntry>();
  for (const group of proofGroups(judged.verdict)) {
    for (const path of group.proof ?? []) {
      if (checked.has(path) || path === "verdict.json") continue;
      const entry = entries.get(path);
      if (!entry || entry.role !== "proof" || !/^[a-f0-9]{64}$/.test(entry.sha256 ?? "") || !Number.isSafeInteger(entry.size) || (entry.size ?? -1) < 0) {
        checked.set(path, { path, role: "proof", reason: entry?.reason ?? "no sandbox record of this file" });
      } else if (entry.reason) checked.set(path, entry);
      else if (/^[A-Za-z0-9._-]+$/.test(path) && files.has(path) && sameBytes(join(dir, path), entry)) {
        checked.set(path, { ...entry, published: path });
      } else checked.set(path, { ...entry, reason: "the server did not receive the tested file" });
    }
  }
  delete judged.proofPending;
  judged.proofChecked = true;
  judged.outcome = judged.verdict.verdict = "PASS";
  // Only a size and digest without a finish-time rejection attest that the sandbox had the file.
  const unproven = [...checked.values()].filter(e => e.reason && (!e.sha256 || e.size === undefined || entries.get(e.path)?.reason));
  blockMissingProof(judged, unproven.map(e => `Missing proof "${e.path}": ${e.reason}.`), unproven.map(e => e.path));
  const checkedEntries = planned.entries.map(e => !e.first && checked.has(e.path) ? checked.get(e.path)! : e);
  checkedEntries.push(...[...checked.values()].filter(e => !entries.has(e.path)));
  const settled = judgeProof(judged, { ...planned, entries: checkedEntries });
  const saved = db.settleProof(run.id, run.verdict, unproven.length ? "BLOCKED" : "PASS", JSON.stringify(settled));
  if (saved && files.has("verdict.json")) {
    try { writeFileSync(join(dir, "verdict.json"), JSON.stringify(settled.verdict, null, 2) + "\n"); } catch { /* the run's verdict is saved */ }
  }
  return saved;
}
