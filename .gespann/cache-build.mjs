import { readFileSync } from "node:fs";

// Build the checkout's Dockerfiles with local BuildKit caches and leave the repo untouched.
const file = process.argv[2];
let dockerfile = readFileSync(file, "utf8");

if (file === "Dockerfile") {
  dockerfile = dockerfile.replace(/^RUN (?=npm ci\b|npm run build\b)/gm, "RUN --mount=type=cache,id=gespann-app-npm,target=/root/.npm ");
} else {
  const target = "/src/orchestrator/target";
  const binary = target + "/release/gespann-orchestrator";
  const savedBinary = "/tmp/gespann-orchestrator";
  const sourceMounts = [
    "--mount=type=cache,id=gespann-cargo-registry,target=/usr/local/cargo/registry",
    "--mount=type=cache,id=gespann-cargo-git,target=/usr/local/cargo/git",
  ].join(" ");
  const buildMounts = `${sourceMounts} --mount=type=cache,id=gespann-cargo-target,target=${target},sharing=locked`;
  const build = "cargo build --release --locked";
  // Retain the production dependency-first build. Export the executable from the cache mount.
  if (dockerfile.includes(`RUN touch src/main.rs src/lib.rs && ${build}\n`) && dockerfile.includes(binary)) {
    dockerfile = dockerfile
      .replace(/^RUN (?=mkdir src\b|touch src\/main\.rs\b)/gm, `RUN ${buildMounts} `)
      // License collection reads the same Cargo metadata and crate sources as the build.
      .replace(/^RUN (?=sh collect-licenses\.sh\b)/gm, `RUN ${sourceMounts} `)
      .replace(`&& ${build}\n`, `&& ${build} && install ${binary} ${savedBinary}\n`)
      .replace(`COPY --from=build ${binary} `, `COPY --from=build ${savedBinary} `);
  }
}
process.stdout.write(dockerfile);
