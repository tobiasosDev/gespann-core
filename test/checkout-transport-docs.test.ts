import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const doc = (name: string) => readFileSync(new URL(`../docs/${name}`, import.meta.url), "utf8");

test("the mirror docs say that a mirror cannot ask for a login and what it may serve", () => {
  const selfHost = doc("self-host.md");
  const section = selfHost.split("### What a mirror exposes")[1]?.split("\n### ")[0] ?? "";
  assert.match(section, /cannot ask the checkout for a login/);
  assert.match(section, /every program running in any sandbox that can reach the mirror can read everything the mirror serves/);
  assert.match(section, /<PROVIDER>_CHECKOUT_GIT_MIRROR/);
  assert.match(section, /Serve from a mirror only repositories that every project using that sandbox provider may read/);
  assert.match(doc("access.md"), /cannot ask for a login, so any code in a sandbox that can reach a mirror can read everything it serves/);
});

test("the transport docs say the runner install needs the sandbox's own proxy, CA and mirror setup", () => {
  const selfHost = doc("self-host.md");
  assert.doesNotMatch(selfHost, /If only the sandbox needs a proxy or private CA, configure it here/);
  const section = selfHost.split("### What these settings do not cover")[1]?.split("\n## ")[0] ?? "";
  assert.match(section, /runner install/);
  assert.match(section, /tobiasosDev\/gespann-core\.git/);
  for (const need of ["HTTPS_PROXY", "system certificate store", "insteadOf", "registry"]) assert.ok(section.includes(need), need);
});

test("the runner install docs give Node 24 an explicit way to trust a private CA", () => {
  const section = doc("self-host.md").split("### What these settings do not cover")[1]?.split("\n## ")[0] ?? "";
  assert.match(section, /NODE_EXTRA_CA_CERTS=\/[^\x60\s]+\.pem/);
  assert.match(section, /NODE_USE_SYSTEM_CA=1/);
  assert.doesNotMatch(section, /Git and npm use by default/);
});
