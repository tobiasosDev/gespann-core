import { createServer } from "node:http";
import { after, before } from "node:test";

/** A reachable entry URL for runner tests whose actual subject is elsewhere in prepare. */
export function setupCopyHttp(): void {
  const server = createServer((_, response) => { response.writeHead(204).end(); });
  before(async () => {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("the test copy did not bind a TCP port");
    process.env.TEST_COPY_URL = `http://127.0.0.1:${address.port}/`;
  });
  after(() => {
    delete process.env.TEST_COPY_URL;
    server.closeAllConnections();
    server.close();
  });
}
