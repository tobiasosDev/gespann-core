// Runs on the SSH host. Discover live processes instead of signaling recorded PIDs that the
// host could have recycled. Detached services still inherit HOME or run under the checkout.
const fs = require("node:fs");
const net = require("node:net");
const dgram = require("node:dgram");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, execFileSync } = require("node:child_process");
const [home, run, action] = process.argv.slice(1);

function optional(read, inaccessible = false) {
  try {
    return read();
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes(error.code)) return;
    if (inaccessible && ["EACCES", "EPERM"].includes(error.code)) return;
    throw error;
  }
}

function inSandbox(directory) {
  return directory === home || directory?.startsWith(home + "/");
}

function lsof(args) {
  const result = spawnSync("lsof", ["-nP", ...args], { encoding: "utf8", timeout: 5000 });
  if (result.error) throw result.error;
  // lsof exits 1 with no matching files. A query error must never count as an empty result.
  if (result.status === 0 || (result.status === 1 && !result.stderr.trim())) return result.stdout.trim().split("\n");
  throw new Error("could not list open files with lsof");
}

function sandboxProcesses() {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,pgid=,uid=,stat="], { encoding: "utf8", timeout: 5000 })
    .trim().split("\n").map(line => line.trim().split(/\s+/))
    .map(([pid, group, uid, state]) => ({ pid: Number(pid), group: Number(group), uid: Number(uid), state }));
  const ownGroup = rows.find(row => row.pid === process.pid)?.group;
  if (!ownGroup) throw new Error("could not identify the cleanup command's process group");
  const candidates = rows.filter(row => row.uid === process.getuid() && row.group > 1 && row.group !== ownGroup && !row.state.startsWith("Z"));
  if (!candidates.length) return [];
  const owned = new Set();
  if (process.platform === "linux") {
    for (const { pid } of candidates) {
      const cwd = optional(() => fs.readlinkSync(`/proc/${pid}/cwd`), true);
      const environment = optional(() => fs.readFileSync(`/proc/${pid}/environ`, "utf8"), true);
      if (inSandbox(cwd) || environment?.split("\0").includes(`HOME=${home}`)) owned.add(pid);
    }
  } else {
    let pid;
    for (const line of lsof(["-a", "-p", candidates.map(row => row.pid).join(","), "-d", "cwd", "-Fpn"])) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      if (line.startsWith("n") && inSandbox(line.slice(1))) owned.add(pid);
    }
  }
  const groups = new Set(candidates.filter(row => owned.has(row.pid)).map(row => row.group));
  return candidates.filter(row => groups.has(row.group));
}

function openPorts(processes) {
  const ports = [];
  if (process.platform === "linux") {
    const sockets = new Set();
    for (const { pid } of processes) {
      const directory = `/proc/${pid}/fd`;
      for (const fd of optional(() => fs.readdirSync(directory)) ?? []) {
        const target = optional(() => fs.readlinkSync(path.join(directory, fd)));
        const inode = /^socket:\[(\d+)\]$/.exec(target ?? "")?.[1];
        if (inode) sockets.add(inode);
      }
    }
    for (const table of ["tcp", "tcp6", "udp", "udp6"]) {
      const entries = optional(() => fs.readFileSync(`/proc/net/${table}`, "utf8"));
      for (const entry of (entries ?? "").trim().split("\n").slice(1)) {
        // Linux proc_pid_net(5): local address at field 1, state at 3, socket inode at 9.
        const fields = entry.trim().split(/\s+/);
        if (!sockets.has(fields[9]) || (table.startsWith("tcp") && fields[3] !== "0A")) continue;
        ports.push(`${table.slice(0, 3)}:${parseInt(fields[1].split(":")[1], 16)}`);
      }
    }
  } else {
    const selector = ["-a", "-p", processes.map(row => row.pid).join(",")];
    for (const [protocol, flags] of [["tcp", ["-iTCP", "-sTCP:LISTEN"]], ["udp", ["-iUDP"]]]) {
      for (const line of lsof([...selector, ...flags, "-Fn"])) {
        const port = line.startsWith("n") && /:(\d+)$/.exec(line.split("->")[0]);
        if (port) ports.push(`${protocol}:${port[1]}`);
      }
    }
  }
  return ports;
}

function copyPort() {
  const runs = path.join(home, "gespann", "runs");
  const id = run || optional(() => fs.readFileSync(path.join(runs, "last"), "utf8").trim());
  if (!/^[0-9a-f]{12}$/.test(id ?? "")) return;
  const state = optional(() => fs.readFileSync(path.join(runs, id, "work", "state.json"), "utf8"));
  const url = JSON.parse(state ?? "{}").url;
  if (!url) return;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return; // An unexpanded recipe URL may have been saved before env.up.
  }
  const local = ["localhost", "[::1]", "0.0.0.0", "[::]", os.hostname(),
    ...Object.values(os.networkInterfaces()).flat().map(entry => entry.address)];
  if (!local.includes(parsed.hostname) && !parsed.hostname.startsWith("127.")) return;
  if (parsed.protocol === "http:") return Number(parsed.port || 80);
  if (parsed.protocol === "https:") return Number(parsed.port || 443);
}

async function bind(port, protocol, host) {
  const ipv6 = host.includes(":");
  const socket = protocol === "tcp" ? net.createServer() : dgram.createSocket(ipv6 ? "udp6" : "udp4");
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    if (protocol === "tcp") socket.listen({ port, host }, () => socket.close(resolve));
    else socket.bind(port, host, () => socket.close(resolve));
  }).catch(error => {
    if (ipv6 && ["EAFNOSUPPORT", "EADDRNOTAVAIL", "EPROTONOSUPPORT"].includes(error.code)) return;
    throw new Error(`${protocol.toUpperCase()} port ${port} is not free (${error.code})`);
  });
}

async function cleanup() {
  const file = path.join(home, ".gespann-cleanup-ports");
  const ports = new Set(JSON.parse(optional(() => fs.readFileSync(file, "utf8")) ?? "[]"));
  const app = copyPort();
  if (app) ports.add(`tcp:${app}`);
  const processes = sandboxProcesses();
  if (action !== "verify" && processes.length) {
    for (const port of openPorts(processes)) ports.add(port);
  }
  if (action === "verify") {
    if (processes.length) throw new Error("sandbox process groups are still running");
    // On macOS a wildcard bind can succeed while another process holds a specific address.
    const addresses = new Set(["0.0.0.0", "::"]);
    for (const [name, interfaces] of Object.entries(os.networkInterfaces())) {
      for (const { address, scopeid } of interfaces) addresses.add(scopeid ? `${address}%${name}` : address);
    }
    for (const binding of ports) {
      if (!/^(tcp|udp):[1-9]\d{0,4}$/.test(binding)) throw new Error("invalid recorded port");
      const [protocol, port] = binding.split(":");
      for (const address of addresses) await bind(Number(port), protocol, address);
    }
    fs.rmSync(file, { force: true });
    return;
  }
  if (ports.size) {
    fs.writeFileSync(file + ".tmp", JSON.stringify([...ports]), { mode: 0o600 });
    fs.renameSync(file + ".tmp", file);
  }
  if (action === "terminate") {
    // Discover again between signals so a process group whose members exited doesn't get a
    // second signal based on a stale observation.
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      const groups = new Set(sandboxProcesses().map(row => row.group));
      for (const group of groups) {
        try {
          process.kill(-group, signal);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
      if (groups.size) await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (sandboxProcesses().length) throw new Error("could not stop the sandbox's process groups");
    // A client lost between creating its reservation marker and recording the PID leaves an
    // empty marker. The host process check above covers it as well.
    fs.rmSync(path.join(home, ".gespann-foreground"), { recursive: true, force: true });
  }
}

cleanup().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
