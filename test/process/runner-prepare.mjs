// The real `prepare` of one checkout's sandbox runner (argv[2]), on the key file a worker wrote (argv[3]),
// for a pull request whose own recipe lists the services in argv[4]. Prints what the app's start command
// saw of each key and what prepare reported, as one JSON line. versions.mjs runs it for old and new runners.
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [runnerRoot, keysFile, accessJson, dir, verdictJson] = process.argv.slice(2);
const access = JSON.parse(accessJson);
const { prepare, finish } = await import(pathToFileURL(join(runnerRoot, "src/verify/run.ts")).href);
const { parseRecipe } = await import(pathToFileURL(join(runnerRoot, "src/verify/recipe.ts")).href);

const git = (...args) => {
  const r = spawnSync("git", ["-C", repo, "-c", "user.email=t@example.test", "-c", "user.name=t", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const repo = join(dir, "repo");
mkdirSync(repo, { recursive: true });
git("init", "-q", "-b", "main");
writeFileSync(join(repo, "README.md"), "base\n");
git("add", "-A");
git("commit", "-qm", "base");
const base = git("rev-parse", "HEAD");
writeFileSync(join(repo, "cart.html"), "the change\n");
git("add", "-A");
git("commit", "-qm", "pr");
const head = git("rev-parse", "HEAD");

const copy = createServer((_, res) => res.writeHead(204).end()).listen(0, "127.0.0.1");
await new Promise((resolve) => copy.once("listening", resolve));
const recipe = `version: 1
trigger: { paths: ["**"] }
env:
  up: 'echo "SHOP=\${SHOP_KEY:-} OTHER=\${OTHER_KEY:-}" > "$GESPANN_WORK/seen"'
  down: "true"
  url: http://127.0.0.1:${copy.address().port}/
access: ${JSON.stringify(access)}
`;
const recipeFile = join(repo, "verify.yml");
writeFileSync(recipeFile, recipe);
const ctx = { root: repo, recipeFile, pr: "7", head, base, run: "0123456789ab", work: join(dir, "run", "work"), out: join(dir, "run", "out") };
const prepared = await prepare(ctx, parseRecipe(recipe), [], keysFile, false);
let result;
if (verdictJson) {
  writeFileSync(join(ctx.out, "cart.png"), Buffer.from("89504e470d0a1a0a0000000d", "hex"));
  writeFileSync(join(ctx.out, "verdict.json"), verdictJson);
  result = await finish(ctx, parseRecipe(recipe), 1000);
}
copy.close();
let seen = null;
try {
  seen = readFileSync(join(ctx.work, "seen"), "utf8").trim();
} catch {
  // the copy never started
}
process.stdout.write(`${JSON.stringify({ prepared, seen, result })}\n`);
process.exit(0);
