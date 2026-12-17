// Stream Codex's JSONL inside the sandbox. Only the last completed turn's
// answer leaves it. Diagnostics share the log and older events lack a phase.
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

let reply, completed;
for await (const line of createInterface({ input: process.stdin })) {
  let event;
  try { event = JSON.parse(line); } catch { continue; }
  if (event?.type === "turn.started" || event?.type === "turn.failed") {
    reply = completed = undefined;
  } else if (event?.type === "turn.completed") {
    completed = reply;
  } else if (event?.type === "item.completed" && event.item?.type === "agent_message") {
    const { phase, text } = event.item;
    if (phase == null || phase === "final_answer") reply = text;
  }
}
if (typeof completed !== "string" || !completed.trim()) {
  console.error("could not read the completed repair reply");
  process.exit(1);
}

// Never follow a replacement symlink or truncate a hard-linked file. Rename
// within the same filesystem so a takeover sees the complete answer at once.
const destination = process.argv[1];
const temp = mkdtempSync(destination + ".");
try {
  const file = join(temp, "reply");
  writeFileSync(file, completed, { mode: 0o600, flag: "wx" });
  renameSync(file, destination);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
