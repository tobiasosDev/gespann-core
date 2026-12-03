import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
export function git(cwd, args) {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}
export function gitOk(cwd, args) {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    return r.status === 0 ? r.stdout : undefined;
}
export function repoRoot(cwd) {
    return git(cwd, ["rev-parse", "--show-toplevel"]).trim();
}
/** Local, uncommitted data shared by all worktrees of a repo: <git-common-dir>/gespann. */
export function dataDir(root) {
    const common = git(root, ["rev-parse", "--git-common-dir"]).trim();
    return join(isAbsolute(common) ? common : resolve(root, common), "gespann");
}
export function readJson(path) {
    if (!existsSync(path))
        return undefined;
    return JSON.parse(readFileSync(path, "utf8"));
}
export function writeJson(path, value) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(tmp, path);
}
export function now() {
    return new Date().toISOString();
}
