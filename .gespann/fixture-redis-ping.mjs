import { createConnection } from "node:net";

const url = new URL(process.env.REDIS_URL);
if (url.protocol !== "redis:" || url.hostname !== "127.0.0.1" || !url.port) {
  throw new Error("Expected the Redis block to supply a loopback REDIS_URL before setup");
}
const socket = createConnection({ host: url.hostname, port: Number(url.port) });
socket.setTimeout(5000, () => socket.destroy(new Error("Redis did not answer during setup")));
socket.once("connect", () => socket.write("*1\r\n$4\r\nPING\r\n"));
let reply = "";
for await (const chunk of socket) {
  reply += chunk;
  if (reply.includes("\r\n")) {
    socket.destroy();
    break;
  }
}
if (reply !== "+PONG\r\n") throw new Error("Redis did not return PONG during setup");
console.log("Redis answered through REDIS_URL before the demo site started");
