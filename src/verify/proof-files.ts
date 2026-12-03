import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { lstat, mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { manifestFile, proofGroups, proofPath, type ProofEntry, type ProofManifest } from "./proof.ts";
import type { Verdict } from "./verdict.ts";

const control = "verdict.json";
const image = /\.(png|jpe?g|gif|webp)$/i;

const loadSharp = async () => (await import("sharp")).default;

function imageSignature(head: Buffer): boolean {
  const text = head.toString("latin1");
  return head.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" || head.subarray(0, 3).toString("hex") === "ffd8ff"
    || text.startsWith("GIF87a") || text.startsWith("GIF89a") || (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP");
}

/** The previous runner checked regular files and image signatures without decoding images. */
export function legacyProofOk(out: string, path: string): boolean {
  try {
    let parent = out;
    for (const part of path.split("/").slice(0, -1)) {
      parent = join(parent, part);
      if (!lstatSync(parent).isDirectory()) return false;
    }
    const file = join(out, path);
    if (!lstatSync(file).isFile()) return false;
    if (!image.test(path)) return true;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const head = Buffer.alloc(12);
      return fstatSync(fd).isFile() && imageSignature(head.subarray(0, readSync(fd, head, 0, head.length, 0)));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** The previous worker's collector: top-level regular files with plain names up to 100 MiB. */
const LEGACY_MAX_FILE = 100 * 1024 * 1024;

/** True when a worker without manifest collection copies this cited file to the server. */
export function legacyCollected(out: string, path: string): boolean {
  if (!/^[A-Za-z0-9._-]+$/.test(path) || path.startsWith(".") || !proofPath(path) || !legacyProofOk(out, path)) return false;
  try {
    return lstatSync(join(out, path)).size <= LEGACY_MAX_FILE;
  } catch {
    return false;
  }
}

async function inspect(out: string, path: string, role: ProofEntry["role"], sharp?: Awaited<ReturnType<typeof loadSharp>>): Promise<ProofEntry> {
  const entry: ProofEntry = { path, role };
  if (!proofPath(path)) return { ...entry, reason: "not a public relative output path" };
  try {
    const file = resolve(out, path);
    let parent = out;
    for (const part of path.split("/").slice(0, -1)) {
      parent = join(parent, part);
      if (!(await lstat(parent)).isDirectory()) return { ...entry, reason: "not a regular output file" };
    }
    const stat = await lstat(file);
    if (!stat.isFile()) return { ...entry, reason: "not a regular output file" };
    entry.size = stat.size;
    let head: Buffer | undefined;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) {
      const bytes = chunk as Buffer;
      head ??= bytes.subarray(0, 12);
      hash.update(bytes);
    }
    entry.sha256 = hash.digest("hex");
    if (role === "proof" && image.test(path)) {
      if (!sharp) {
        if (!head || !imageSignature(head)) entry.reason = "image signature is missing or invalid";
      } else {
        try {
          const decoder = sharp(file);
          const { format } = await decoder.metadata();
          if (!["png", "jpeg", "gif", "webp"].includes(format)) throw new Error();
          await decoder.resize(1, 1).raw().toBuffer();
        } catch {
          entry.reason = "image could not be decoded";
        }
      }
    }
    const after = await lstat(file);
    if (after.ino !== stat.ino || after.ctimeMs !== stat.ctimeMs || after.size !== stat.size) entry.reason = "file changed during inspection";
    return entry;
  } catch (err) {
    return { ...entry, reason: (err as NodeJS.ErrnoException).code === "ENOENT" ? "file is missing" : "file could not be read" };
  }
}

async function* mediaPaths(out: string, parent = ""): AsyncGenerator<string> {
  for (const entry of await readdir(join(out, parent), { withFileTypes: true })) {
    const path = parent ? parent + "/" + entry.name : entry.name;
    if (!proofPath(path)) continue;
    if (entry.isDirectory()) yield* mediaPaths(out, path);
    else if (entry.isFile() && (image.test(path) || /\.(mp4|webm)$/i.test(path) || path === "proxy-events.jsonl")) yield path;
  }
}

/** Finish snapshots cited bytes. Finalization adds clips rendered after finish and proof from a combined verdict. */
export async function writeProofManifest(out: string, verdict: Verdict | null, previous?: ProofManifest, firstOut?: string, decoder = loadSharp): Promise<ProofManifest> {
  const entries: ProofEntry[] = [];
  const cited = new Set(verdict ? proofGroups(verdict).flatMap((g) => g.proof ?? []) : []);
  cited.delete(control);
  const prior = new Map(previous?.entries.filter((e) => e.role === "proof").map((e) => [e.path, e]));
  await mkdir(out, { recursive: true });
  if (!(await lstat(out)).isDirectory()) throw new Error("Output folder is not a directory");
  let sharp;
  let signatureOnly = previous?.signatureOnly;
  if ([...cited].some((path) => image.test(path) && !prior.has(path))) {
    try { sharp = await decoder(); }
    catch { signatureOnly = true; }
  }
  for (const path of cited) entries.push(prior.get(path) ?? await inspect(out, path, "proof", sharp));
  entries.push(await inspect(out, control, "control"));
  for await (const path of mediaPaths(out)) {
    if (!cited.has(path)) entries.push(await inspect(out, path, "artifact"));
  }
  if (firstOut && firstOut !== out) {
    const log = await inspect(firstOut, "proxy-events.jsonl", "artifact");
    if (!log.reason) entries.push({ ...log, first: true });
  }
  const manifest: ProofManifest = { version: 1, entries, ...(signatureOnly && { signatureOnly }) };
  const tmp = join(out, manifestFile + "." + randomUUID());
  await writeFile(tmp, JSON.stringify(manifest), { flag: "wx" });
  await rename(tmp, join(out, manifestFile));
  return manifest;
}
