import { readFileSync } from "node:fs";

const readme = readFileSync(0, "utf8");
const cli = readme.split(/^## /m).find((section) => /^CLI\r?\n/.test(section));
const install = cli?.match(/^```bash\r?\n([^\r\n]+)/m)?.[1];
const pinnedInstall = /^npm i -g github:tobiasosDev\/gespann-core#cli-v\d+\.\d+\.\d+( --allow-git=root)?$/;
const sourceInstall = 'git clone https://github.com/tobiasosDev/gespann-core.git && (cd gespann-core && npm ci && npm run build && archive=$(npm pack --ignore-scripts --silent) && npm install -g "./$archive")';

if (install && (pinnedInstall.test(install) || install === sourceInstall)) {
  console.log(install);
} else {
  console.error("README.md must install a versioned cli-v release or clone, build, pack and install the CLI from source.");
  process.exitCode = 1;
}
