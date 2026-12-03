import type { Verdict } from "./verdict.ts";

export const manifestFile = ".gespann-proof.json";
const given = /^(private-)?reference-[0-9]+\.(png|jpe?g|gif|webp)$/i;

export interface ProofEntry {
  path: string;
  role: "proof" | "artifact" | "control";
  first?: boolean;
  size?: number;
  sha256?: string;
  reason?: string;
  published?: string;
}
export interface ProofManifest {
  version: 1;
  /** Set by a worker that copied the entries itself; a runner's own manifest is only a proposal. */
  collected?: true;
  signatureOnly?: boolean;
  entries: ProofEntry[];
}

export function proofGroups(v: Verdict) {
  return [v, ...v.checks, ...(v.goals ?? []), ...(v.references ?? [])];
}

export function proofPath(path: string): boolean {
  return !/[\\\r\n\0]/.test(path) && path.split("/").every((part) => part.length > 0 && !part.startsWith(".")) && !given.test(path.split("/").at(-1) ?? "");
}
