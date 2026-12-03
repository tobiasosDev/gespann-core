import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Only this exact PR image can be replaced by the checked-in original. Other
// references, including later images with the same name, must be left alone.
const work = process.env.GESPANN_WORK;
const pr = join(work, "pr.md");
const manifest = join(work, "references.json");
const url = "https://raw.githubusercontent.com/tobiasosDev/gespann-core/pr-media/target-images-live/target-mismatch.png";
if (existsSync(pr) && existsSync(manifest) && readFileSync(pr, "utf8").includes(`![Expected: Projects header](${url})`)) {
  const references = JSON.parse(readFileSync(manifest, "utf8"));
  const matches = references.filter((r) => r.from === "PR" && r.alt === "Expected: Projects header" && /^reference-\d+\.png$/.test(r.file));
  if (matches.length === 1) {
    const destination = join(work, "references", matches[0].file);
    if (existsSync(destination)) {
      copyFileSync(join(process.env.GESPANN_PROJECT, "projects-header-reference.png"), destination);
      console.log(`Restored original Projects header reference: ${matches[0].file}`);
    }
  }
}
