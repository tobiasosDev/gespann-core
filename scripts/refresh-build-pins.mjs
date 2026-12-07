import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const files = [
  "Dockerfile", "lite/Dockerfile", "lite/sandbox.Dockerfile", "orchestrator/Dockerfile",
  "orchestrator/sandbox.Dockerfile", ".gespann/Fixture.Dockerfile", ".buildkite/viewport-proof.Dockerfile",
];
const run = (command, args) => execFileSync(command, args, { encoding: "utf8" }).trim();
const images = new Map();
const digestOf = (image) => {
  if (!images.has(image)) {
    const digest = run("docker", ["buildx", "imagetools", "inspect", image, "--format", "{{.Manifest.Digest}}"]);
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`No manifest digest for ${image}`);
    images.set(image, digest);
  }
  return images.get(image);
};

const dockerKey = execFileSync("curl", ["-fsSL", "--max-time", "30", "https://download.docker.com/linux/debian/gpg"]);
const keyHash = createHash("sha256").update(dockerKey).digest("hex");
const toolchain = "lite/sandbox/toolchain";
const codex = run("npm", ["view", "@openai/codex", "version"]);
const playwright = run("npm", ["view", "@playwright/mcp", "version"]);
const claude = run("npm", ["view", "@anthropic-ai/claude-code", "version"]);
const copilot = run("npm", ["view", "@github/copilot", "version"]);
for (const version of [codex, playwright, copilot, claude]) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Expected a release version for each sandbox tool.");
}
const changes = files.map((file) => {
  let contents = readFileSync(file, "utf8").replace(
    /(^FROM |^COPY --from=)([^\s@]+:[^\s@]+)@sha256:[0-9a-f]{64}/gm,
    (_, prefix, image) => `${prefix}${image}@${digestOf(image)}`,
  );
  if (file === "lite/sandbox.Dockerfile") {
    contents = contents.replace(/[0-9a-f]{64}(?=  \/etc\/apt\/keyrings\/docker\.asc)/, keyHash);
  }
  return [file, contents];
});
function lock(directory, packages) {
  execFileSync("npm", ["install", "--prefix", directory, "--package-lock-only", "--save-exact", "--ignore-scripts",
    "--no-audit", "--no-fund", ...packages], { stdio: "inherit" });
}
lock(toolchain, [`@openai/codex@${codex}`, `@playwright/mcp@${playwright}`]);
lock(".gespann/fixture-tools", [`@openai/codex@${codex}`, `@github/copilot@${copilot}`]);
lock("src/verify/toolchain/claude", [`@anthropic-ai/claude-code@${claude}`]);
lock("src/verify/toolchain/copilot", [`@github/copilot@${copilot}`]);
for (const [file, contents] of changes) writeFileSync(file, contents);
