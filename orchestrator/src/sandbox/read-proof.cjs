// Run inside the sandbox. Its configured home may point to a mounted volume.
const fs = require("node:fs");
const [home, root, relative, snapshot, limit] = process.argv.slice(1);
const prefix = home.endsWith("/") ? home : home + "/";
if (!home.startsWith("/") || (root !== home && !root.startsWith(prefix))) process.exit(1);
const dirs = root === home ? [] : root.slice(prefix.length).split("/");
const parts = relative.split("/");
if (dirs.some(name => !name || name === "." || name === "..") ||
    parts.some(name => !name || name.startsWith("."))) process.exit(1);

const leaf = parts.pop();
// chdir follows the trusted home once and pins the resulting directory.
process.chdir(home);
for (const name of [...dirs, ...parts]) {
  const before = fs.lstatSync(name, { bigint: true });
  if (!before.isDirectory()) process.exit(1);
  process.chdir(name);
  const after = fs.statSync(".", { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino) process.exit(1);
}
const fd = fs.openSync(leaf, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
const stat = fs.fstatSync(fd);
if (!stat.isFile()) process.exit(1);
if (snapshot) {
  if (stat.size > Number(limit)) process.exit(1);
  const output = fs.openSync(snapshot, "wx", 0o600);
  const stream = require("node:stream/promises");
  // Bound the copy even if the source grows while being read.
  if (stat.size) {
    stream.pipeline(
      fs.createReadStream(null, { fd, end: stat.size - 1 }),
      fs.createWriteStream(null, { fd: output }),
    ).catch(() => { process.exitCode = 1; });
  } else {
    fs.closeSync(fd);
    fs.closeSync(output);
  }
} else {
  fs.createReadStream(null, { fd }).pipe(process.stdout);
}
