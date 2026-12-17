import { once } from "node:events";
import { createServer } from "node:http";

export const webhookCapturesPath = "/fixture/webhook-receiver";

export async function startWebhookReceiver() {
  const deliveries = [];
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") {
      request.resume();
      response.writeHead(405, { Allow: "POST" }).end();
      return;
    }

    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of request) {
        size += chunk.length;
        if (size <= 256 * 1024) chunks.push(chunk);
      }
    } catch {
      return;
    }
    if (size > 256 * 1024) {
      response.writeHead(413).end();
      return;
    }

    deliveries.push({
      path: request.url,
      headers: request.headers,
      rawBody: Buffer.concat(chunks).toString("utf8"),
    });
    if (deliveries.length > 100) deliveries.shift();
    response.writeHead(204).end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The webhook receiver has no TCP address");
  const url = `http://127.0.0.1:${address.port}/incoming`;

  return {
    url,
    inspect(response) {
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify({ url, deliveries }, null, 2));
    },
  };
}
