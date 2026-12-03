import { readFileSync, writeFileSync } from "node:fs";

const key = `lin_api_${"a".repeat(40)}`;
const issues = [
  { identifier: "ENG-12", title: "Make release notes discoverable", description: "Show a Release notes link to /release-notes on the demo home page.", url: "https://linear.app/acceptance/issue/ENG-12/release-notes" },
  { identifier: "OPS-5", title: "Link release notes for operations", description: "Show a Release notes link to /release-notes on the demo home page.", url: "https://linear.app/acceptance/issue/OPS-5/release-notes" },
];

export function createLinearFixture(origin, stateFile) {
  let state;
  try { state = JSON.parse(readFileSync(stateFile, "utf8")); } catch { state = {}; }
  const save = () => writeFileSync(stateFile, JSON.stringify(state));
  return {
    async fetch(init) {
      if (new Headers(init.headers).get("authorization") !== key) return Response.json({ errors: [{ message: "Authentication required" }] }, { status: 401 });
      if (state.fail) return Response.json({ errors: [{ message: "Fixture Linear unavailable" }] }, { status: 503 });
      let body;
      try { body = JSON.parse(init.body); } catch { return Response.json({ errors: [{ message: "Invalid request" }] }, { status: 400 }); }
      if (body.query?.includes("viewer")) return Response.json({ data: { viewer: { organization: { name: "Acceptance Workspace", urlKey: "acceptance" } } } });
      if (!body.query?.includes("attachmentsForURL")) return Response.json({ errors: [{ message: "Unsupported query" }] }, { status: 400 });
      const vars = body.variables ?? {};
      const wanted = new Set((vars.filter?.or ?? []).map((f) => `${f.team.key.eqIgnoreCase}-${f.number.eq}`.toUpperCase()));
      const attached = state.attached && vars.url === `${origin}/fixture/github/acceptance-fixture/gespann-demo/pull/42` ? [issues[1]] : [];
      return Response.json({ data: { attachmentsForURL: { nodes: attached.map((issue) => ({ issue })) }, ...(vars.byId ? { issues: { nodes: issues.filter((issue) => wanted.has(issue.identifier)) } } : {}) } });
    },
    async browser(request) {
      if (request.method === "POST") {
        if (request.headers.get("origin") !== origin) return new Response("Invalid origin", { status: 403 });
        const form = await request.formData();
        const action = form.get("action");
        if (action === "attach") state.attached = true;
        else if (action === "detach") state.attached = false;
        else if (action === "fail") state.fail = true;
        else if (action === "restore") state.fail = false;
        else return new Response("Unknown action", { status: 400 });
        save();
        return Response.redirect(`${origin}/fixture/linear`, 303);
      }
      return new Response(`<!doctype html><html><meta charset="utf-8"><title>Linear fixture</title><body style="font:16px system-ui;max-width:660px;margin:4rem auto"><h1>Linear fixture</h1><p>Acceptance Workspace: ENG-12 and OPS-5. OPS-5 is ${state.attached ? "attached" : "not attached"} to PR #42. Service is ${state.fail ? "unavailable" : "available"}.</p><form method="post"><button name="action" value="${state.attached ? "detach" : "attach"}">${state.attached ? "Detach" : "Attach"} OPS-5 ${state.attached ? "from" : "to"} PR #42</button><button name="action" value="${state.fail ? "restore" : "fail"}">${state.fail ? "Restore Linear" : "Make Linear unavailable"}</button></form><p><a href="/fixture/github/acceptance-fixture/gespann-demo/pull/42">PR #42</a> · <a href="/settings#linear">Linear settings</a></p></body></html>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    },
  };
}
