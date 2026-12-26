import { once } from "node:events";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "@playwright/test";
import { startDemoServer } from "./demo-server.mjs";

test("demo.close() does not wait on an idle TCP socket that sent no bytes", async () => {
  const demo = await startDemoServer();
  const { hostname, port } = new URL(demo.baseURL);
  const socket = connect(Number(port), hostname);
  socket.on("error", () => {});
  let closed;
  let timer;
  try {
    await once(socket, "connect");
    // Let the server accept the socket before closing; the client sends nothing,
    // matching Chromium's speculative preconnect sockets.
    await delay(50);
    closed = demo.close().then(() => "closed");
    const timedOut = new Promise((resolve) => {
      timer = setTimeout(() => resolve("timed-out"), 1_000);
    });
    expect(await Promise.race([closed, timedOut])).toBe("closed");
  } finally {
    clearTimeout(timer);
    socket.destroy();
    await (closed ?? demo.close());
  }
});
