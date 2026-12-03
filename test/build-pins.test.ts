import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const text = (file: string) => readFileSync(new URL(file, new URL("../", import.meta.url)), "utf8");

test("external Docker images and sandbox package downloads have reviewed pins", () => {
  for (const file of [
    "Dockerfile", "lite/Dockerfile", "lite/sandbox.Dockerfile", "orchestrator/Dockerfile",
    "orchestrator/sandbox.Dockerfile", ".gespann/Fixture.Dockerfile", ".buildkite/viewport-proof.Dockerfile",
  ]) {
    const images = [...text(file).matchAll(/(?:^FROM |^COPY --from=)([^\s]+:[^\s]+)/gm)];
    assert.ok(images.length, file);
    for (const [, image] of images) assert.match(image as string, /@sha256:[0-9a-f]{64}$/, file);
  }
  const { packages } = JSON.parse(text("lite/sandbox/toolchain/package-lock.json")) as {
    packages: Record<string, { version?: string; integrity?: string }>;
  };
  for (const [name, info] of Object.entries(packages)) {
    if (name) assert.match(info.integrity ?? "", /^sha512-/, name);
  }
  for (const file of ["orchestrator/sandbox.Dockerfile", "lite/sandbox.Dockerfile"]) {
    assert.match(text(file), /cd \/opt\/gespann-tools && npm ci\b/);
  }
});
