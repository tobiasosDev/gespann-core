import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { BATCH_PLAN_FILE, runBatch } from "../../dist/verify/batch.js";
import { startMirror } from "../../dist/verify/mirror.js";
import { proofOk } from "../../dist/verify/run.js";

test("runBatch executes setup + multi-check plan with progress merge, proof PNGs, dialogs and failure hints", async () => {
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (url === "/login") {
      res.end(`<!doctype html><html><head><title>Login</title></head><body><main>
        <h1>Sign in</h1>
        <form id="f"><label for="em">Email</label><input id="em" name="email"><button type="submit">Log in</button></form>
        <script>document.getElementById('f').addEventListener('submit', e => { e.preventDefault(); location.href = '/invoices?u=' + encodeURIComponent(document.getElementById('em').value); });</script>
      </main></body></html>`);
      return;
    }
    if (url.startsWith("/invoices")) {
      res.end(`<!doctype html><html><head><title>Invoices</title></head><body><main>
        <h1>Invoices</h1>
        <span class="badge open">Open</span>
        <span class="badge paid">Paid</span>
        <div id="total">CHF 4,240.15</div>
        <a href="/detail">View INV-1</a>
      </main></body></html>`);
      return;
    }
    res.end(`<!doctype html><html><head><title>Detail</title></head><body><main><h1>INV-1</h1><p>Status: Open</p><button id="pay" onclick="if(confirm('Pay INV-1?')) document.getElementById('msg').textContent='Paid!';">Pay</button><p id="msg"></p></main></body></html>`);
  });

  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const dir = mkdtempSync(join(tmpdir(), "gespann-batch-"));
  try {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    const work = join(dir, "work");
    const out = join(dir, "out");

    const report = await runBatch(
      {
        url: baseUrl,
        setup: [
          { action: "goto", url: "/login" },
          { action: "fill", label: "Email", value: "tester@acme.test" },
          { action: "click", text: "Log in" },
          { action: "wait", url: "/invoices" },
        ],
        checks: [
          {
            id: "check-1",
            expect: "Invoice list shows badges and open total",
            focus: true,
            steps: [
              { action: "wait", selector: "#total" },
              { action: "eval", js: "document.getElementById('total')?.textContent" },
            ],
            assert: [
              { visible: "Open" },
              { selector: "#total", equals: "CHF 4,240.15" },
              { noConsoleErrors: true },
              { noHorizontalOverflow: true },
            ],
            shot: "invoices.png",
          },
          {
            id: "check-2",
            expect: "Clicking an invoice opens its detail page",
            focus: true,
            steps: [
              { action: "click", text: "View INV-1" },
              { action: "wait", url: "/detail" },
            ],
            assert: [{ visible: "Status: Open" }],
            shot: "detail.png",
          },
          {
            id: "check-3",
            expect: "Missing element fails cleanly with interactive hints",
            steps: [{ action: "click", selector: "#does-not-exist", timeout: 400 }],
          },
        ],
      },
      { work, out, headless: true },
    );

    expect(report.ok).toBe(false);
    expect(report.checks).toHaveLength(3);
    expect(report.checks[0]?.result).toBe("pass");
    expect(report.checks[0]?.evals).toEqual(["CHF 4,240.15"]);
    expect(report.checks[0]?.shotOk).toBe(true);
    expect(proofOk(join(out, "invoices.png"))).toBe(true);

    expect(report.checks[1]?.result).toBe("pass");
    expect(report.checks[1]?.shotOk).toBe(true);
    expect(proofOk(join(out, "detail.png"))).toBe(true);

    expect(report.checks[2]?.result).toBe("fail");
    expect(report.checks[2]?.error).toBeTruthy();
    expect(report.checks[2]?.elements?.length ?? 0).toBeGreaterThan(0);

    const progress = JSON.parse(readFileSync(join(work, "progress.json"), "utf8"));
    expect(typeof progress.plannedMs).toBe("number");
    expect(progress.checks.map((c) => [c.id, c.result])).toEqual([
      ["check-1", "pass"],
      ["check-2", "pass"],
      ["check-3", "fail"],
    ]);

    // Follow-up batch merges into existing progress.json and captures JS dialog text.
    const retry = await runBatch(
      {
        url: baseUrl,
        checks: [
          {
            id: "check-3",
            expect: "Follow-up batch preserves prior checks and captures dialog messages",
            steps: [
              { action: "goto", url: "/detail" },
              { action: "dialog", accept: true },
              { action: "click", selector: "#pay" },
            ],
            assert: [{ visible: "INV-1" }, { contains: "Paid!" }],
          },
        ],
      },
      { work, out, headless: true },
    );
    expect(retry.ok).toBe(true);
    expect(retry.checks[0]?.dialogs).toEqual([{ type: "confirm", message: "Pay INV-1?", accepted: true }]);

    const merged = JSON.parse(readFileSync(join(work, "progress.json"), "utf8"));
    expect(merged.checks.map((c) => [c.id, c.result])).toEqual([
      ["check-1", "pass"],
      ["check-2", "pass"],
      ["check-3", "pass"],
    ]);

    const savedPlan = JSON.parse(readFileSync(join(work, BATCH_PLAN_FILE), "utf8"));
    expect(savedPlan.setup).toHaveLength(4);
    expect(savedPlan.checks.map((c) => c.id)).toEqual(["check-1", "check-2", "check-3"]);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runBatch auto-waits for async SPA hydration inside the multi-viewport mirror and records mirror warnings", async () => {
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (url === "/projects") {
      res.end(`<!doctype html><html><head><title>Projects</title></head><body><main>
        <div id="loading">Loading projects...</div>
        <div id="content" style="display:none">
          <h1>Projects</h1>
          <p id="count">Projects (2)</p>
          <div style="width:600px;height:20px;background:#ccc">Wide banner</div>
        </div>
        <script>
          setTimeout(() => {
            document.getElementById('loading').style.display = 'none';
            document.getElementById('content').style.display = 'block';
          }, 550);
        </script>
      </main></body></html>`);
      return;
    }
    res.end("<!doctype html><html><body><main>Home</main></body></html>");
  });

  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const appUrl = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), "gespann-batch-mirror-"));
  const work = join(dir, "work");
  const out = join(dir, "out");
  const mirror = await startMirror({
    target: appUrl,
    viewports: [
      { id: "desktop", name: "Desktop", width: 1280, height: 720 },
      { id: "mobile", name: "Mobile", width: 390, height: 844 },
    ],
  });
  try {
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "prepared.json"), JSON.stringify({ url: appUrl, mirror: mirror.url }));
    const report = await runBatch(
      {
        checks: [
          {
            id: "projects-header",
            expect: "Projects header renders after async fetch",
            focus: true,
            steps: [{ action: "goto", url: `${appUrl}/projects` }],
            assert: [
              { visible: "Projects (2)" },
              { hidden: "Loading projects..." },
              { contains: "Projects (2)" },
              { noHorizontalOverflow: true },
            ],
            shot: "projects.png",
          },
        ],
      },
      { work, out, url: mirror.url, viewport: "1700x900", headless: true },
    );

    expect(report.ok).toBe(true);
    expect(report.checks[0]?.result).toBe("pass");
    expect(report.checks[0]?.shotOk).toBe(true);
    expect(proofOk(join(out, "projects.png"))).toBe(true);
    expect(report.checks[0]?.textExcerpt).toContain("Projects (2)");
    expect(report.checks[0]?.mirrorWarnings?.some((w) => w.includes("Mobile") && w.includes("scrolls sideways"))).toBe(true);

    // Saved plan normalizes the ephemeral origin into a portable relative path.
    const saved = JSON.parse(readFileSync(join(work, BATCH_PLAN_FILE), "utf8"));
    expect(saved.checks[0]?.steps?.[0]?.url).toBe("/projects");
  } finally {
    await mirror.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
