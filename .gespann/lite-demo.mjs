import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

const page = readFileSync(new URL("./index.html", import.meta.url));
createServer((req, res) => {
  if (req.url !== "/") {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page);
}).listen(0, "127.0.0.1", function () {
  appendFileSync(process.env.GESPANN_ENV, `DEMO_URL=http://127.0.0.1:${this.address().port}\n`);
});
