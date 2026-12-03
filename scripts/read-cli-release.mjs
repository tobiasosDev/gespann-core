import { readFileSync } from "node:fs";

const readme = readFileSync(0, "utf8");
const cli = readme.split(/^## /m).find((section) => /^CLI\r?\n/.test(section));
const install = cli?.match(/^```bash\r?\n([^\r\n]+)/m)?.[1];
const version = install?.match(/^npm i -g github:tobiasosDev\/gespann-core#cli-v(\d+\.\d+\.\d+)$/)?.[1];

if (version) {
  console.log(version);
} else if (!install?.startsWith("git clone https://github.com/tobiasosDev/gespann-core.git && ")) {
  console.error("README.md must install a versioned cli-v release or build the CLI from source.");
  process.exitCode = 1;
}
