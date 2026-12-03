const fs = require("node:fs");
const path = require("node:path");

const [gespann, ...active] = process.argv.slice(1);
const root = path.join(gespann, "runs");
const retention = 7 * 24 * 60 * 60 * 1000;
let budget = 1024 ** 3;

function allocatedBytes(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isDirectory()) return stat.blocks * 512;
  return stat.blocks * 512 + fs.readdirSync(file).reduce((size, entry) => size + allocatedBytes(path.join(file, entry)), 0);
}

if (fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
  const completed = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[\da-f]{12}$/.test(entry.name) || active.includes(entry.name)) continue;
    const dir = path.join(root, entry.name);
    if (!fs.lstatSync(path.join(dir, "work"), { throwIfNoEntry: false })?.isDirectory()) continue;
    const state = path.join(dir, "work", "state.json");
    const st = fs.lstatSync(state, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > 1024 ** 2) continue;
    try {
      if (JSON.parse(fs.readFileSync(state, "utf8")).tornDown === true) completed.push({ dir, at: st.mtimeMs });
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  completed.sort((a, b) => b.at - a.at);
  const cutoff = Date.now() - retention;
  for (const { dir, at } of completed) {
    const hasProof = fs.lstatSync(path.join(dir, "out"), { throwIfNoEntry: false })?.isDirectory();
    const size = hasProof && at > cutoff ? allocatedBytes(dir) : Infinity;
    if (size > budget) fs.rmSync(dir, { recursive: true, force: true });
    else budget -= size;
  }
}

const disk = fs.statfsSync(gespann);
// Exit 3 alone means the disk is full; any other failure is the cleanup's own and does not stop the run.
if (disk.bavail * disk.bsize < 128 * 1024 ** 2) {
  console.error("The sandbox has less than 128 MiB free after run-data cleanup.");
  process.exitCode = 3;
}
