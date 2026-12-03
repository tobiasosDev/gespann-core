import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { Github } from "../src/server/github.ts";

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const app = { appId: "10", privateKey, slug: "gespann", clientId: "id", clientSecret: "secret", webhookSecret: "hook" };

test("each checkout requests a fresh Contents-read token for exactly one repository", async () => {
  const requests: unknown[] = [];
  const gh = new Github(app, async (url, init) => {
    assert.equal(String(url), "https://api.github.com/app/installations/9/access_tokens");
    assert.equal(init?.method, "POST");
    const body = JSON.parse(String(init.body));
    requests.push(body);
    return Response.json({
      token: `fixture-${requests.length}`,
      permissions: { contents: "read", metadata: "read" },
      repositories: [{ id: body.repository_ids[0] }],
    }, { status: 201 });
  });

  await assert.rejects(async () => gh.checkoutToken(9, 0), /repository ID/);
  assert.equal(await gh.checkoutToken(9, 21), "fixture-1");
  assert.equal(await gh.checkoutToken(9, 22), "fixture-2");
  assert.equal(await gh.checkoutToken(9, 21), "fixture-3");
  assert.deepEqual(requests, [21, 22, 21].map(id => ({ repository_ids: [id], permissions: { contents: "read" } })));
});

test("checkout refuses a token whose response does not prove the requested scope", async () => {
  const scoped = { token: "fixture", repositories: [{ id: 21 }], permissions: { contents: "read" } };
  for (const response of [
    { ...scoped, repositories: undefined },
    { ...scoped, repositories: [{ id: 22 }] },
    { ...scoped, repositories: [{ id: 21 }, { id: 22 }] },
    { ...scoped, permissions: { contents: "write" } },
    { ...scoped, permissions: { contents: "read", issues: "read" } },
  ]) {
    const gh = new Github(app, async () => Response.json(response, { status: 201 }));
    await assert.rejects(async () => gh.checkoutToken(9, 21), /did not confirm repository-scoped read access/);
  }
});

test("revocation authenticates as the checkout token itself", async () => {
  const gh = new Github(app, async (url, init) => {
    assert.equal(String(url), "https://api.github.com/installation/token");
    assert.equal(init?.method, "DELETE");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-checkout-token");
    return new Response(null, { status: 204 });
  });
  await gh.revokeCheckoutToken("fixture-checkout-token");
});
