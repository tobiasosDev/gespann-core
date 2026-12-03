// Copied into the fixture Git repository. The demo copy and CI use the same routes.
import { readFileSync } from "node:fs";

const catalog = JSON.parse(readFileSync(new URL("./catalog.json", import.meta.url), "utf8"));
const preferences = readFileSync(new URL("./preferences.html", import.meta.url), "utf8");

function page(res, status, title, body = "") {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><title>${title}</title><h1>${title}</h1>${body}`);
}

export function smokePage(req, res) {
  switch (req.url) {
    case "/smoke/sign-in":
      if (req.method === "POST") {
        let form = "";
        req.on("data", (chunk) => { form += chunk; });
        req.on("end", () => {
          const values = new URLSearchParams(form);
          const valid = values.get("user") === "demo" && values.get("password") === "fixture-demo-password";
          page(res, valid ? 200 : 401, valid ? "Demo account" : "Sign-in failed");
        });
      } else {
        page(res, 200, "Demo sign-in", '<form method="post"><label>User <input name="user"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>');
      }
      return true;
    case "/smoke/catalog":
      page(res, 200, "Demo catalog", `<p>${catalog.edition}</p>`);
      return true;
    case "/smoke/export":
      page(res, 200, "Catalog export ready", `<p>${catalog.edition}</p><a download="catalog.json" href="data:application/json,${encodeURIComponent(JSON.stringify(catalog))}">Download catalog</a>`);
      return true;
    case "/smoke/preferences":
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(preferences);
      return true;
    default:
      return false;
  }
}
