// The runner's source repository as the worker reads it (orchestrator/src/runner.rs): a smart-HTTP ref
// advertisement and raw files by commit. Each ref names a checkout on disk, e.g. this one ("main") and the
// previous release's (versions.mjs), so the worker establishes which runner it installs without GitHub.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { listen } from "./child.mjs";

const pkt = (line) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;

/** `refs`: ref name → checkout root. Returns the URL for GESPANN_SOURCE_URL and each ref's commit. */
export async function runnerSource(t, refs) {
  const commits = Object.fromEntries(Object.entries(refs).map(([ref, root]) => [ref, createHash("sha1").update(`${ref}\0${root}`).digest("hex")]));
  const roots = Object.fromEntries(Object.entries(refs).map(([ref, root]) => [commits[ref], root]));
  const reads = [];
  const url = await listen(t, (method, { pathname, searchParams }) => {
    if (method === "GET" && pathname === "/core.git/info/refs" && searchParams.get("service") === "git-upload-pack") {
      const lines = Object.entries(commits).map(([ref, sha], i) => pkt(`${sha} refs/heads/${ref}${i === 0 ? "\0multi_ack" : ""}\n`));
      return { body: Buffer.from([pkt("# service=git-upload-pack\n"), "0000", ...lines, "0000"].join("")) };
    }
    const raw = pathname.match(/^\/core\/raw\/([0-9a-f]{40})\/(.+)$/);
    if (method === "GET" && raw && roots[raw[1]]) {
      reads.push(raw[2]);
      try {
        return { body: readFileSync(join(roots[raw[1]], raw[2])) };
      } catch {
        return { status: 404, body: Buffer.from("") };
      }
    }
    return { status: 404, body: Buffer.from("") };
  });
  return { url: `${url}/core`, commits, reads };
}
