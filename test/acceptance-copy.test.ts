import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

test("the acceptance build reuses its input paths and reads fresh checkout contents", () => {
  const repo = mkdtempSync(join(tmpdir(), "gespann-copy-"));
  try {
    const fixture = resolve(".gespann");
    const bin = join(repo, "bin");
    mkdirSync(bin);
    mkdirSync(join(repo, "orchestrator"));
    writeFileSync(join(bin, "realpath"), '#!/bin/sh\nprintf "%s\\n" "$2"\n', { mode: 0o755 });
    writeFileSync(join(bin, "flock"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(bin, "docker"), `#!/bin/bash
set -eu
if [[ "$1" = image ]]; then echo sha256:fake; exit; fi
while [[ "$1" != --file ]]; do shift; done
file=$2
context=\${@: -1}
printf '%s %s\\n' "$file" "$context" >> "$GESPANN_WORK/inputs"
if [[ -f "$file.dockerignore" ]]; then cat "$file.dockerignore" >> "$GESPANN_WORK/content"; fi
cat "$file" >> "$GESPANN_WORK/content"
if [[ "$context" != . ]]; then
  git --git-dir="$context/gespann-core.git" rev-parse HEAD >> "$GESPANN_WORK/content"
fi
`, { mode: 0o755 });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q");
    writeFileSync(join(repo, "package.json"), "{}\n");
    writeFileSync(join(repo, "package-lock.json"), "{}\n");
    writeFileSync(join(repo, "orchestrator", "Dockerfile"), "FROM scratch\n");
    const build = (run: string, step: string, ignore: boolean) => {
      const work = join(repo, run);
      mkdirSync(work);
      writeFileSync(join(repo, "Dockerfile"), `FROM scratch\nRUN npm ci # ${step}\n`);
      const ignoreFile = join(repo, "Dockerfile.dockerignore");
      if (ignore) writeFileSync(ignoreFile, "ignored-first-only\n");
      else rmSync(ignoreFile);
      git("add", "-A", "--", "Dockerfile*", "orchestrator", "package.json", "package-lock.json");
      git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", step);
      const env = {
        PATH: `${bin}:${process.env.PATH}`,
        GESPANN_WORK: work,
        GESPANN_PROJECT: fixture,
        GESPANN_RUN: run,
        ACCEPTANCE_EXTERNAL_WORKER: "1",
      };
      execFileSync("bash", [join(fixture, "copy.sh"), "build"], { cwd: repo, env });
      const content = readFileSync(join(work, "content"), "utf8");
      assert.ok(content.includes(git("rev-parse", "HEAD")));
      assert.ok(content.includes(step));
      assert.equal(content.includes("ignored-first-only"), ignore);
      assert.equal(readFileSync(join(work, "image"), "utf8").trim(), "sha256:fake");
      return readFileSync(join(work, "inputs"), "utf8");
    };
    assert.equal(build("run1", "first", true), build("run2", "second", false));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
