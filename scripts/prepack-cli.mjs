import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

if (!existsSync("node_modules/typescript/package.json") || !existsSync("node_modules/vite/package.json")) {
  console.error("Run npm ci to install build dependencies before packing gespann.");
  process.exit(1);
}

execFileSync(process.execPath, [process.env.npm_execpath, "run", "build"], { stdio: "inherit" });
const { bin } = JSON.parse(readFileSync("package.json", "utf8"));
if (!readFileSync(bin.gespann, "utf8").startsWith("#!/usr/bin/env node\n") || !readFileSync("dist/web/index.html", "utf8").trim()) {
  throw new Error("The gespann executable or web build is invalid.");
}
