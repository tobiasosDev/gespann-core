import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import type { TestContext } from "node:test";

export async function serve(t: TestContext, listener: RequestListener): Promise<string> {
  const http = createServer(listener);
  t.after(() => new Promise<void>((done) => {
    http.close(() => done());
    http.closeAllConnections();
  }));
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", resolve);
  });
  const address = http.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}
