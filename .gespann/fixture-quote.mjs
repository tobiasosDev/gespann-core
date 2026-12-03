import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:http";

export const quoteProxySupported = existsSync("/app/dist/verify/proxy.js");
export const quoteUpstream = "http://127.0.0.1:38593/v1";
export const quoteKey = "demo-provider-fixture-key-1234";
export const quoteRecordingDir = ".gespann/recordings/quotes";
export const quoteScenarioFile = "quote-scenario.json";

export const quoteEntries = {
  fallback: { name: "DEMO_QUOTE_PROXY_KEY", about: "Demo quote recording proxy", url: "DEMO_QUOTE_PROXY_URL", live: "miss" },
  offline: { name: "DEMO_QUOTE_OFFLINE_KEY", about: "Demo quote recordings only", url: "DEMO_QUOTE_OFFLINE_URL", live: "never" },
};

export const quoteScenarios = [
  { number: 48, title: "Replay the default delivery quote", provider: "fallback", destinations: ["standard"], expect: "The default delivery quote shows Delivery tomorrow from the recording." },
  { number: 49, title: "Request an unrecorded quote with live calls disabled", provider: "offline", destinations: ["remote"], expect: "A delivery quote is available for the remote address." },
  { number: 50, title: "Fetch an express quote on a recording miss", provider: "fallback", destinations: ["standard", "express"], expect: "The standard quote replays and the express quote shows Delivery today from the provider." },
];

const quotes = {
  standard: "Delivery tomorrow",
  express: "Delivery today",
  remote: "Delivery in three days",
};

export async function startQuoteProvider() {
  const server = createServer((req, res) => {
    const destination = req.url?.match(/^\/v1\/quotes\/(standard|express|remote)$/)?.[1];
    const [status, body] = req.method !== "GET" || !destination
      ? [404, { error: "Unknown quote request" }]
      : req.headers.authorization === `Bearer ${quoteKey}`
        ? [200, { quote: quotes[destination], mode: "keyed stand-in" }]
        : [401, { error: "Invalid fixture key" }];
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  });
  server.listen(Number(new URL(quoteUpstream).port), "127.0.0.1");
  await once(server, "listening");
}
