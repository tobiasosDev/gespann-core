import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "smol-toml";
import { checkAgentKey } from "../src/server/agentkeys.ts";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { open } from "../src/server/openrouter.ts";
import { claudeMcpConfig, copilotMcpConfig, ensureCli, grokConfig, keyVariable, LastMessage, launch, mcpServersFromCodex, runAgent, TesterError, TESTER_CLI_VERSIONS, type TesterAgent, type TesterErrorCode } from "../src/verify/agents.ts";

// The browser tool as docs/self-host.md sets it up for Codex, plus one HTTP server and a disabled one.
const CODEX_CONFIG = `
model = "gpt-6.1-terra"

[mcp_servers.browser]
command = "/home/gespann/.local/bin/playwright-mcp"
args = ["--browser", "chromium", "--viewport-size", "1440x900"]
env_vars = ["DISPLAY"]
env = { PLAYWRIGHT_BROWSERS_PATH = "/home/gespann/.cache/ms-playwright" }
tool_timeout_sec = 120

[mcp_servers.docs]
url = "https://docs.example.com/mcp"
bearer_token_env_var = "DOCS_TOKEN"
http_headers = { "X-Team" = "qa" }

[mcp_servers.off]
command = "nope"
enabled = false
`;

test("the browser tools of Codex's config reach Claude Code, Copilot and Grok", () => {
  const servers = mcpServersFromCodex(CODEX_CONFIG, { DISPLAY: ":91", DOCS_TOKEN: "t0k" });
  assert.deepEqual(
    servers.map((s) => s.name),
    ["browser", "docs"],
    "a disabled server stays off",
  );
  const [browser, docs] = servers;
  assert.deepEqual(browser?.env, { DISPLAY: ":91", PLAYWRIGHT_BROWSERS_PATH: "/home/gespann/.cache/ms-playwright" }, "the sandbox's own DISPLAY, as Codex passes it");
  assert.deepEqual(docs?.headers, { "X-Team": "qa", Authorization: "Bearer t0k" });

  const claude = JSON.parse(claudeMcpConfig(servers));
  assert.deepEqual(claude.mcpServers.browser, { type: "stdio", command: "/home/gespann/.local/bin/playwright-mcp", args: ["--browser", "chromium", "--viewport-size", "1440x900"], env: browser?.env });
  assert.deepEqual(claude.mcpServers.docs, { type: "http", url: "https://docs.example.com/mcp", headers: docs?.headers });

  const copilot = JSON.parse(copilotMcpConfig(servers));
  assert.equal(copilot.mcpServers.browser.type, "local");
  assert.deepEqual(copilot.mcpServers.browser.tools, ["*"], "Copilot offers only the tools it is told to");

  const grok = parse(grokConfig('installer_source = "script"\n[mcp_servers.old]\ncommand = "x"\n', servers)) as Record<string, Record<string, Record<string, unknown>>>;
  assert.equal((grok as unknown as Record<string, unknown>).installer_source, "script", "the installer's settings stay");
  assert.deepEqual(Object.keys(grok.mcp_servers ?? {}), ["browser", "docs"], "servers from an earlier run are replaced");
  assert.equal(grok.mcp_servers?.browser?.tool_timeout_sec, 120);
  assert.equal(grok.cli?.auto_update, false, "the runner keeps the installed version");
  assert.equal(JSON.stringify(parse(grokConfig("not = [toml", []))), JSON.stringify({ cli: { auto_update: false }, mcp_servers: {} }), "a broken config starts over");
});

test("invalid optional MCP entries warn while required entries must have a transport", () => {
  const warnings: string[] = [];
  const config = '[mcp_servers.docs]\nenv_vars = ["TOKEN"]\n[mcp_servers.playwright]\ncommand = "playwright-mcp"\nrequired = true\n';
  const servers = mcpServersFromCodex(config, {}, (warning) => warnings.push(warning));
  assert.deepEqual(servers.map(({ name, required }) => ({ name, required })), [{ name: "playwright", required: true }]);
  assert.match(warnings.join("\n"), /Optional MCP server "docs" needs a command or URL/);
  assert.throws(() => mcpServersFromCodex(config.replace('command = "playwright-mcp"', ''), {}, () => {}), /Required MCP server/);
});

test("each CLI runs headless with every tool allowed, the PR's own agent settings left out", () => {
  const base = { prompt: "test the PR", promptFile: "/w/prompt.txt", mcpFile: "/w/mcp.json" };
  const claude = launch("claude", { ...base, model: "claude-sonnet-5-5", effort: "medium" });
  assert.equal(claude.bin, "claude");
  assert.equal(claude.stdin, "test the PR");
  for (const a of ["-p", "--dangerously-skip-permissions", "--strict-mcp-config"]) assert.ok(claude.args.includes(a), a);
  assert.deepEqual(claude.args.slice(claude.args.indexOf("--setting-sources"), claude.args.indexOf("--setting-sources") + 2), ["--setting-sources", "user"]);
  // The scrub would force every command into Claude Code's own sandbox, without Docker: the copy could not run.
  assert.equal(claude.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, undefined);
  assert.equal(claude.env.IS_SANDBOX, "1", "sandboxes may run as root");

  const copilot = launch("copilot", { ...base, model: "auto" });
  assert.deepEqual(copilot.args.slice(0, 2), ["-p", "test the PR"]);
  for (const a of ["--allow-all", "--disable-builtin-mcps", "@/w/mcp.json"]) assert.ok(copilot.args.includes(a), a);
  assert.equal(copilot.args[copilot.args.indexOf("--secret-env-vars") + 1], "COPILOT_GITHUB_TOKEN");
  const long = launch("copilot", { ...base, prompt: "x".repeat(200_000) });
  assert.match(long.args[1] as string, /Your task is in the file \/w\/prompt\.txt/, "a prompt too long for one argument goes by file");

  const grok = launch("grok", { ...base, model: "grok-4.7", effort: "high" });
  assert.deepEqual(grok.args.slice(0, 2), ["--prompt-file", "/w/prompt.txt"]);
  for (const a of ["--always-approve", "-m", "grok-4.7", "--effort", "high"]) assert.ok(grok.args.includes(a), a);

  assert.equal(keyVariable("claude", "sk-ant-oat01-abc"), "CLAUDE_CODE_OAUTH_TOKEN");
  assert.equal(keyVariable("claude", "sk-ant-api03-abc"), "ANTHROPIC_API_KEY");
  assert.equal(keyVariable("copilot", "github_pat_x"), "COPILOT_GITHUB_TOKEN");
  assert.equal(keyVariable("grok", "xai-x"), "XAI_API_KEY");
});

test("the last message is the agent's final answer, as codex exec -o writes it", () => {
  const claude = new LastMessage("claude");
  for (const l of [
    '{"type":"system","subtype":"init"}',
    '{"type":"assistant","message":{"content":[{"type":"text","text":"Opening the page"},{"type":"tool_use","name":"browser_navigate"}]}}',
    '{"type":"result","subtype":"success","result":"cannot: the copy has no mail server"}',
  ])
    claude.line(l);
  assert.equal(claude.text, "cannot: the copy has no mail server");

  // Copilot's JSONL, as `copilot -p … --output-format json` prints it (1.0.116).
  const copilot = new LastMessage("copilot");
  for (const l of [
    '{"type":"assistant.message_delta","data":{"deltaContent":"P"}}',
    '{"type":"assistant.message","data":{"content":"","toolRequests":[{"name":"bash"}]}}',
    '{"type":"assistant.message","data":{"content":"{\\"ok\\":true}","phase":"final_answer"}}',
    '{"type":"result","exitCode":0}',
  ])
    copilot.line(l);
  assert.equal(copilot.text, '{"ok":true}');

  const grok = new LastMessage("grok");
  grok.line('{"text":"done","stopReason":"EndTurn","sessionId":"a"}');
  assert.equal(grok.text, "done");

  // What grok 1.0.92 prints: a warning, then the object over many lines.
  const pretty = new LastMessage("grok");
  const out = `warning: grok-4.20 has no effort levels; ignoring --effort medium\n${JSON.stringify({ text: '{"word": "KUMQUAT"}', stopReason: "end_turn", usage: { output_tokens: 273 } }, null, 2)}`;
  for (const l of `${out}\nWarning: disconnecting MCP\n`.split("\n")) pretty.line(l);
  assert.equal(pretty.text, '{"word": "KUMQUAT"}');

  const plain = new LastMessage("grok");
  plain.line("Error: not authenticated");
  assert.equal(plain.text, "", "an error is no answer: it would become the suggested checks");
  assert.equal(plain.printed, "Error: not authenticated", "it goes into the failed step's output instead");
  plain.note("401: invalid x-api-key");
  assert.equal(plain.text, "");
  assert.match(plain.printed, /401: invalid x-api-key$/, "stderr counts for the error too");

  // A failed step names the error, not the progress message before it.
  const failed = new LastMessage("copilot");
  failed.line('{"type":"assistant.message","data":{"content":"I will inspect the tests"}}');
  failed.note("Error: rate limit exceeded");
  assert.equal(failed.failure, "Error: rate limit exceeded");
  const claudeError = new LastMessage("claude");
  claudeError.line('{"type":"result","is_error":true,"result":"Invalid API key"}');
  assert.equal(claudeError.failure, "Invalid API key", "without other output: the error result");
  assert.equal(claudeError.text, "", "a failed result is not an answer");
});

test("Grok reads a large pretty-printed JSON document and ignores the warning that follows it", () => {
  const last = new LastMessage("grok");
  const text = "Done: a literal brace } and an escaped quote \".";
  const doc = JSON.stringify({ metadata: { transcript: "x".repeat(5 * 1024 * 1024) }, text, stopReason: "EndTurn" }, null, 2);
  for (const line of `warning: ignoring effort\n${doc}\nwarning: closed connection`.split("\n")) last.line(line);
  assert.equal(last.text, text);
  assert.equal(last.error(0), undefined);
});

test("Grok reports when an unfinished JSON document exceeds the output limit", () => {
  const last = new LastMessage("grok");
  last.line("{");
  const line = `"part": "${"ä".repeat(3 * 1024 * 1024)}",`;
  for (let i = 0; i < 3; i++) last.line(line);
  last.line('{"text":"partial output"}');
  assert.equal(last.text, "");
  const error = last.error(0);
  assert.ok(error instanceof TesterError);
  assert.equal(error.code, "output-limit");
  assert.match(error.message, /output exceeded 16 MiB/);
});

test("Grok's headless no-credentials error tells the user to reconnect", () => {
  const last = new LastMessage("grok");
  last.line('{"type":"error","message":"Not signed in. To authenticate without a browser, run:\\n  grok login --device-code\\n\\nAlternatively, set the XAI_API_KEY environment variable or run `grok login` on a machine with a browser."}');
  assert.equal(last.error(1)?.code, "sign-in");
});

test("Copilot can finish with assistant deltas and ignores subagent messages", () => {
  const last = new LastMessage("copilot");
  for (const event of [
    { type: "assistant.message_delta", data: { messageId: "old", deltaContent: "Checking…" } },
    { type: "assistant.message_delta", data: { messageId: "final", deltaContent: "Done" } },
    { type: "assistant.message", agentId: "worker", data: { content: "subagent answer" } },
    { type: "assistant.message_delta", data: { messageId: "final", deltaContent: "." } },
    { type: "result", exitCode: 0 },
  ]) last.line(JSON.stringify(event));
  assert.equal(last.text, "Done.");
});

test("provider error events and startup diagnostics explain what to fix", () => {
  const scenarios: { agent: TesterAgent; code: TesterErrorCode; events?: object[]; stderr?: string; exit?: number; message: RegExp }[] = [
    {
      agent: "claude", code: "quota", message: /resets 2026-12-03T10:00:00.000Z/,
      events: [
        { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1796292000 } },
        { type: "result", subtype: "error_during_execution", is_error: true, errors: ["Request failed"] },
      ],
    },
    {
      agent: "claude", code: "quota", message: /resets Feb 4, 9pm \(Africa\/Johannesburg\)/,
      events: [{ type: "result", is_error: true, result: "You've hit your 5-hour limit · resets Feb 4, 9pm (Africa/Johannesburg)" }],
    },
    {
      agent: "claude", code: "sign-in", message: /Reconnect the tester/,
      events: [
        { type: "assistant", error: "authentication_failed", message: { content: [{ type: "text", text: "API Error: 401 OAuth token has expired" }] } },
        { type: "result", subtype: "error_during_execution", errors: ["Request failed"] },
      ],
    },
    {
      agent: "claude", code: "model", message: /model available on your plan/,
      events: [{ type: "result", subtype: "error_during_execution", errors: ["Unknown model"] }],
    },
    {
      agent: "copilot", code: "quota", message: /resets Dec 3 at 4pm/,
      events: [
        { type: "session.error", data: { errorType: "rate_limit", errorCode: "user_model_rate_limited", statusCode: 429, message: "Limit reached. Resets Dec 3 at 4pm" } },
        { type: "result", exitCode: 1 },
      ],
    },
    {
      agent: "copilot", code: "model", message: /model available/,
      events: [{ type: "session.error", data: { errorType: "authorization", statusCode: 403, message: "You do not have access to the model" } }],
    },
    {
      agent: "copilot", code: "mcp", message: /browser service/,
      events: [{ type: "session.mcp_server_status_changed", data: { serverName: "browser", status: "failed" } }],
    },
    {
      agent: "grok", code: "outage", message: /Retry once the provider is back/,
      events: [{ type: "error", message: 'API error: 503 {"error":"Service unavailable"}' }],
    },
    {
      agent: "grok", code: "capabilities", message: /Choose a model with both capabilities/,
      events: [{ type: "error", message: "Model does not support image input" }],
    },
    {
      agent: "grok", code: "sign-in", message: /replace its key/,
      stderr: "Error: not authenticated", exit: 1,
    },
    {
      agent: "grok", code: "mcp", message: /browser tools/,
      stderr: "Warning: failed to connect to MCP server browser",
    },
  ];
  for (const scenario of scenarios) {
    const last = new LastMessage(scenario.agent, [{ name: "browser", required: true }]);
    for (const event of scenario.events ?? []) last.line(JSON.stringify(event));
    if (scenario.stderr) last.note(scenario.stderr);
    const error = last.error(scenario.exit ?? 0);
    assert.ok(error instanceof TesterError, scenario.agent + " " + scenario.code);
    assert.equal(error.code, scenario.code);
    assert.match(error.message, scenario.message);
  }
  const success = new LastMessage("claude", [{ name: "browser", required: true }]);
  success.line(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [{ name: "browser", status: "connected" }, { name: "other", status: "failed" }] }));
  success.line(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: 1796292000 } }));
  success.line(JSON.stringify({ type: "result", subtype: "success", result: "Done" }));
  assert.equal(success.error(0), undefined);
  assert.equal(success.text, "Done");
});

test("a required MCP server can recover from a startup failure", () => {
  const last = new LastMessage("copilot", [{ name: "playwright", required: true }, { name: "docs", required: false }]);
  const status = (serverName: string, status: string) => last.line(JSON.stringify({ type: "session.mcp_server_status_changed", data: { serverName, status } }));
  last.note('Warning: failed to connect to MCP server "playwright"');
  assert.equal(last.error(0)?.code, "mcp");
  status("playwright", "connected");
  last.note('Warning: failed to connect to MCP server "playwright"');
  last.note('Warning: failed to connect to MCP server "docs" (401)');
  last.line('{"type":"assistant.message","data":{"content":"Done","phase":"final_answer"}}');
  assert.equal(last.text, "Done");
  assert.equal(last.error(0), undefined);
  assert.equal(last.error(1)?.code, "unknown", "an optional server's 401 is not a tester sign-in error");
  status("playwright", "failed");
  assert.equal(last.error(0)?.code, "mcp");
  assert.equal(last.text, "");
});

test("first installs use reviewed inputs and reuse the installed binary on the next step", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "gespann-installer-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const fixture = (name: string, script: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  fixture("npm", `
[ "$1" = ci ] || exit 1
if grep -q '@github/copilot' package.json; then name=copilot; else name=claude; fi
grep -q '"integrity"' package-lock.json || exit 1
mkdir -p node_modules/.bin
touch "node_modules/.bin/$name"
chmod +x "node_modules/.bin/$name"
echo "$name" >> "$INSTALL_LOG"
`);
  fixture("curl", `while [ "$1" != -o ]; do shift; done
printf 'different binary' | gzip -c > "$2"`);
  const log = join(bin, "installs");
  const env = { HOME: bin, PATH: `${bin}/prefix/bin:${bin}:/bin:/usr/bin`, NPM_CONFIG_PREFIX: join(bin, "prefix"), INSTALL_LOG: log };
  for (const agent of ["claude", "copilot"] as const) {
    ensureCli(agent, env);
    ensureCli(agent, env);
  }
  assert.throws(() => ensureCli("grok", env), /Could not verify the Grok executable/);
  fixture("grok", "exit 0");
  ensureCli("grok", env);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
    "claude",
    "copilot",
  ]);
  for (const version of Object.values(TESTER_CLI_VERSIONS)) assert.match(version, /^\d+\.\d+\.\d+$/);
});

test("gespann agent: the key file is gone before the agent starts, and the agent gets the key and the browser", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-agent-"));
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  for (const d of [home, bin, join(home, ".codex")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, ".codex", "config.toml"), CODEX_CONFIG);
  const keyFile = join(home, ".gespann-agent-key");
  writeFileSync(keyFile, "sk-ant-oat01-secret-token-0123456789abcdef\n");
  // A stand-in for Claude Code: reports what it sees, as stream-json.
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
cat > ${JSON.stringify(join(dir, "stdin.txt"))}
printf '%s\\n' "$@" > ${JSON.stringify(join(dir, "args.txt"))}
key_file_left=no; [ -e ${JSON.stringify(keyFile)} ] && key_file_left=yes
echo '{"type":"system","subtype":"init"}'
echo "{\\"type\\":\\"result\\",\\"result\\":\\"token=$CLAUDE_CODE_OAUTH_TOKEN api=\${ANTHROPIC_API_KEY:-none} file=$key_file_left\\"}"
echo "progress on stderr" >&2
exit \${FAKE_EXIT:-0}
`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  const promptFile = join(dir, "prompt.txt");
  writeFileSync(promptFile, "Test PR 7.");
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME, DISPLAY: process.env.DISPLAY };
  Object.assign(process.env, { HOME: home, PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: join(home, ".codex"), DISPLAY: ":77" });
  try {
    const code = await runAgent({ agent: "claude", model: "claude-sonnet-5-5", effort: "medium", promptFile, lastFile: join(dir, "last.txt"), logFile: join(dir, "claude.jsonl"), keyFile });
    assert.equal(code, 0, "the agent's exit code");
    assert.equal(readFileSync(join(dir, "last.txt"), "utf8"), "token=sk-ant-oat01-secret-token-0123456789abcdef api=none file=no");
    // A failed step leaves no answer, as codex exec -o does.
    writeFileSync(keyFile, "sk-ant-oat01-secret-token-0123456789abcdef\n");
    process.env.FAKE_EXIT = "3";
    await assert.rejects(runAgent({ agent: "claude", promptFile, lastFile: join(dir, "last.txt"), logFile: join(dir, "claude2.jsonl"), keyFile }), { name: "TesterError", code: "unknown" });
    assert.equal(readFileSync(join(dir, "last.txt"), "utf8"), "");
    delete process.env.FAKE_EXIT;
    writeFileSync(keyFile, "sk-ant-oat01-secret-token-0123456789abcdef\n");
    await runAgent({ agent: "claude", model: "claude-sonnet-5-5", effort: "medium", promptFile, lastFile: join(dir, "last.txt"), logFile: join(dir, "claude.jsonl"), keyFile });
    const base = { agent: "claude" as const, promptFile, lastFile: join(dir, "last.txt"), logFile: join(dir, "errors.jsonl") };
    writeFileSync(join(bin, "claude"), `#!/bin/sh
echo 'Warning: failed to connect to MCP server docs' >&2
echo '{"type":"system","subtype":"init","mcp_servers":[{"name":"browser","status":"connected"},{"name":"docs","status":"failed"}]}'
echo '{"type":"result","subtype":"success","result":"tested"}'
`);
    assert.equal(await runAgent(base), 0);
    assert.equal(readFileSync(base.lastFile, "utf8"), "tested");
    assert.match(readFileSync(base.logFile, "utf8"), /Optional MCP server "docs" could not load/);
    // Provider startup can fail while the CLI still returns 0 and prints a successful result.
    writeFileSync(join(bin, "claude"), `#!/bin/sh
echo '{"type":"system","subtype":"init","mcp_servers":[{"name":"browser","status":"failed"}]}'
echo '{"type":"result","subtype":"success","result":"untested"}'
`);
    await assert.rejects(runAgent(base), { name: "TesterError", code: "mcp" });
    assert.equal(readFileSync(base.lastFile, "utf8"), "");
    assert.match(readFileSync(base.logFile, "utf8"), /"status":"failed"/);
    writeFileSync(join(home, ".codex", "config.toml"), "[mcp_servers.browser");
    rmSync(base.logFile);
    await assert.rejects(runAgent(base), { name: "TesterError", code: "mcp" });
    assert.equal(existsSync(base.logFile), false, "invalid config stops before CLI launch");
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
  assert.equal(existsSync(keyFile), false);
  assert.equal(readFileSync(join(dir, "stdin.txt"), "utf8"), "Test PR 7.");
  const args = readFileSync(join(dir, "args.txt"), "utf8").split("\n");
  const mcp = JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1] as string, "utf8"));
  assert.equal(mcp.mcpServers.browser.env.DISPLAY, ":77", "the browser opens on the sandbox's screen");
  const log = readFileSync(join(dir, "claude.jsonl"), "utf8");
  assert.match(log, /progress on stderr/);
  assert.match(log, /"type":"system"/);
});

test("gespann agent: no key, no agent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-agent-"));
  const keyFile = join(dir, "key");
  writeFileSync(keyFile, "  \n");
  await assert.rejects(runAgent({ agent: "grok", promptFile: join(dir, "p"), lastFile: join(dir, "l"), logFile: join(dir, "j"), keyFile }), { name: "TesterError", code: "sign-in" });
  assert.equal(existsSync(keyFile), false, "even an empty key file goes");
});

/** Anthropic, GitHub and xAI as the key checks need them: one good key each. */
function fakeProviders(seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push(url);
    const h = new Headers(init?.headers);
    if (url.startsWith("https://api.anthropic.com/")) return new Response("{}", { status: h.get("x-api-key") === `sk-ant-api03-${"a".repeat(30)}` ? 200 : 401 });
    if (url === "https://api.githubcopilot.com/models") {
      assert.equal(init?.method, undefined, "no inference call");
      assert.equal(h.get("copilot-integration-id"), "copilot-developer-cli");
      if (h.get("authorization") === `Bearer github_pat_${"g".repeat(30)}`) return Response.json({ data: [{ id: "gpt-6.1-terra", capabilities: { type: "chat" } }] });
      if (h.get("authorization") === `Bearer github_pat_${"e".repeat(30)}`) return Response.json({ data: [{ id: "embedding", capabilities: { type: "embeddings" } }, { id: "chat", capabilities: { type: "chat" }, policy: { state: "disabled" } }] });
      if (h.get("authorization") === `Bearer github_pat_${"p".repeat(30)}`) return new Response("{}", { status: 403 });
      return new Response("{}", { status: 401 });
    }
    if (url === "https://api.github.com/user") return h.get("authorization")?.startsWith("Bearer github_pat_") ? Response.json({ login: "tobi" }) : new Response("{}", { status: 401 });
    if (url === "https://api.x.ai/v1/api-key") {
      if (h.get("authorization") === `Bearer xai-${"x".repeat(40)}`) return new Response(JSON.stringify({ name: "gespann", redacted_api_key: "xai-…xxxx", api_key_blocked: false, api_key_disabled: false }));
      return new Response("{}", { status: 400 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

test("keys are checked with their provider; a Claude token by its form", async () => {
  const seen: string[] = [];
  const f = fakeProviders(seen);
  assert.match((await checkAgentKey("claude", ` sk-ant-oat01-${"t".repeat(40)} `, f)).label, /^Claude subscription token sk-ant-oat01…tttt$/);
  assert.deepEqual(seen, [], "setup-token has no documented non-inference entitlement check");
  assert.match((await checkAgentKey("claude", `sk-ant-api03-${"a".repeat(30)}`, f)).label, /^Anthropic API key/);
  await assert.rejects(checkAgentKey("claude", `sk-ant-api03-${"b".repeat(30)}`, f), /Anthropic does not accept this key/);
  await assert.rejects(checkAgentKey("claude", "sk-or-v1-abc", f), /sk-ant-api/);
  assert.equal((await checkAgentKey("copilot", `github_pat_${"g".repeat(30)}`, f)).label, "GitHub @tobi · github_pat_g…gggg");
  await assert.rejects(checkAgentKey("copilot", `gho_${"h".repeat(36)}`, f), /GitHub Copilot refused this token/);
  await assert.rejects(checkAgentKey("copilot", `github_pat_${"p".repeat(30)}`, f), /Check Copilot Requests permission/);
  await assert.rejects(checkAgentKey("copilot", `github_pat_${"e".repeat(30)}`, f), /no available chat models/);
  await assert.rejects(checkAgentKey("copilot", `ghp_${"g".repeat(36)}`, f), /classic tokens \(ghp_\) do not work with Copilot/, "Copilot refuses classic tokens");
  assert.match((await checkAgentKey("grok", `xai-${"x".repeat(40)}`, f)).label, /^xAI key "gespann"/);
  await assert.rejects(checkAgentKey("grok", `xai-${"y".repeat(40)}`, f), /xAI does not accept this key/);
  const down = (async () => {
    throw new Error("ECONNREFUSED");
  }) as unknown as typeof fetch;
  await assert.rejects(checkAgentKey("grok", `xai-${"x".repeat(40)}`, down), (e: Error & { status?: number }) => e.status === 502 && /xAI did not answer/.test(e.message));
});

test("API: Settings uses every active orchestrator's relay configuration", async (t) => {
  const provider = (platform: "linux" | "macos", relay?: boolean) => ({
    spec: platform === "macos" ? "ssh" : "docker", kind: platform === "macos" ? "ssh" : "docker",
    platform, parallel: 1, why: "fixture", logins: [], default: true, relay,
  });
  const beat = (instance: string, route: ReturnType<typeof provider>, relayVersion: number | undefined) => ({
    instance, kind: route.kind, parallel: 1, why: "fixture", providers: [route], relayVersion,
  });
  const linux = beat("linux-relay", provider("linux", true), 1);
  const direct = beat("linux-direct", provider("linux", false), 1);
  const legacy = beat("old-worker", provider("linux"), undefined);
  const mac = beat("mac-direct", provider("macos", false), 1);
  const seen = [];
  for (const [workers, checkMac] of [[[legacy, linux, legacy, linux], false], [[direct, linux], false], [[mac, linux], true]] as const) {
    const db = new Db(":memory:");
    t.after(() => db.sql.close());
    const app = createApp({ config: loadConfig({ DATA_DIR: tmpdir(), SESSION_SECRET: "fixture-session-secret-for-settings" }), db, github: () => { throw new Error("no GitHub"); }, githubReady: () => false });
    const u = db.upsertUser({ github_id: 1, login: "tester", name: null, avatar: null });
    db.setAgent(u.id, { openrouter_key: "GESPANN_FIXTURE_OPENROUTER" });
    db.createSession("s".repeat(64), u.id);
    if (checkMac) {
      const project = db.createProject({ owner_id: u.id, installation_id: 9, repo: "example/fixture", repo_id: 1, default_branch: "main" });
      db.updateProject(project, { platform: "macos" });
    }
    const settings = async () => {
      const res = await app.request("/api/settings", { headers: { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1" } });
      assert.equal(res.status, 200);
      return (await res.json()).openrouter.sandbox;
    };
    await settings();
    const config = [];
    for (let i = 0; i < workers.length; i += 2) {
      // Both writes can land before the server looks. The second must not erase the first.
      for (const worker of workers.slice(i, i + 2)) {
        db.setSetting("orchestrator", JSON.stringify({ ...worker, beat: i }));
      }
      const placement = await settings();
      config.push({ place: placement.place, platforms: placement.platforms });
    }
    seen.push(config);
  }
  const unknown = { place: "unknown", platforms: [{ platform: "linux", place: "unknown" }] };
  assert.deepEqual(seen, [
    [unknown, unknown],
    [{ place: "in", platforms: [{ platform: "linux", place: "in" }] }],
    [{ place: "mixed", platforms: [{ platform: "linux", place: "out" }, { platform: "macos", place: "in" }] }],
  ]);
});

test("API: Claude Code, Copilot and Grok keys and models; setup starts once the key is there; keys never leave the server", async () => {
  const config = loadConfig({ DATA_DIR: "/tmp/gespann-test-data" });
  const db = new Db(":memory:");
  const server = createApp({ config, db, github: () => { throw new Error("no github in this test"); }, githubReady: () => false, fetch: fakeProviders() });
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: "T", avatar: null });
  db.setRepos(u.id, [{ role: "read", repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  db.createSession("s".repeat(64), u.id);
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  const h = { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1" };
  const get = async (path: string) => (await server.request(`/api${path}`, { headers: h })).json();
  const post = async (path: string, body: unknown) => server.request(`/api${path}`, { method: "POST", headers: { ...h, "Content-Type": "application/json" }, body: JSON.stringify(body) });

  const s0 = await get("/settings");
  assert.deepEqual(
    s0.keyAgents.map((a: { id: string; connected: boolean }) => [a.id, a.connected]),
    [
      ["claude", false],
      ["copilot", false],
      ["grok", false],
    ],
  );
  db.setCodex(u.id, { codex_state: "connected" });
  assert.equal((await post("/settings/agent", { agent: "claude" })).status, 200);
  assert.equal(db.agentReady(u.id), false, "a Codex sign-in does not run Claude Code");
  assert.equal(db.project(p)?.setup, "none");

  assert.equal((await post("/settings/agents/gemini/key", { key: "x" })).status, 404);
  const refused = await post("/settings/agents/claude/key", { key: `sk-ant-api03-${"b".repeat(30)}` });
  assert.equal(refused.status, 400);
  const token = `sk-ant-oat01-${"t".repeat(40)}`;
  assert.equal((await post("/settings/agents/claude/key", { key: token })).status, 200);
  assert.equal(db.project(p)?.setup, "queued", "the key is all Claude Code needs: the setup starts by itself");
  assert.equal((await post("/settings/agents/claude/model", { model: "bad model" })).status, 400);
  assert.equal((await post("/settings/agents/claude/model", { model: "claude-sonnet-5-5" })).status, 200);

  const s1 = await get("/settings");
  assert.equal(s1.agent, "claude");
  const claude = s1.keyAgents.find((a: { id: string }) => a.id === "claude");
  assert.deepEqual([claude.connected, claude.model, claude.name], [true, "claude-sonnet-5-5", "Claude Code"]);
  const detail = await get(`/projects/${p}`);
  assert.deepEqual([detail.agent, detail.agent_ready, detail.agent_model], ["claude", true, "claude-sonnet-5-5"]);
  for (const body of [s1, detail]) assert.equal(JSON.stringify(body).includes("tttttttttttttttt"), false, "the key never leaves the server");
  const stored = db.sql.prepare("select claude_key from users where id = ?").get(u.id) as { claude_key: string };
  assert.equal(open(config.sessionSecret, stored.claude_key), token, "kept sealed, as the orchestrator opens it");

  // Each agent keeps its own key; switching needs that agent's key.
  assert.equal((await post("/settings/agent", { agent: "grok" })).status, 200);
  assert.equal(db.agentReady(u.id), false);
  assert.equal((await post("/settings/agents/grok/key", { key: `xai-${"x".repeat(40)}` })).status, 200);
  assert.equal(db.agentReady(u.id), true);
  // Where each account is during a test, by the installation's configuration, per platform that serves the user.
  const placed = async (id: string) => (await get("/settings")).keyAgents.find((a: { id: string }) => a.id === id).sandbox;
  // Where it is, apart from how long the heartbeat behind it lasts (checked once below).
  const place = async (id: string) => {
    const { expiresIn: _, ...where } = await placed(id);
    return where;
  };
  assert.deepEqual(await place("grok"), { place: "unknown", platforms: [] }, "unknown until the orchestrator says");
  const provider = (platform: string, relay?: boolean) => ({ spec: platform === "macos" ? "ssh" : "docker", kind: "docker", platform, parallel: 2, why: "", logins: [], default: true, ...(relay === undefined ? {} : { relay }) });
  const say = (providers: object[], extra: object = {}) => db.setSetting("orchestrator", JSON.stringify({ kind: "docker", parallel: 2, why: "", providers, instance: "i", beat: new Date().toISOString(), relayVersion: 1, ...extra }));
  say([provider("linux", true)]);
  assert.deepEqual(await place("grok"), { place: "out", platforms: [{ platform: "linux", place: "out" }] }, "an API key on a relayed provider");
  const until = (await placed("grok")).expiresIn;
  assert.ok(until > 55_000 && until <= 60_000, `the promise lasts as long as the heartbeat: ${until}`);
  assert.equal((await place("claude")).place, "in", "a Claude subscription token cannot go through the relay");
  say([provider("linux", true), provider("macos", false)]);
  assert.deepEqual(await place("grok"), { place: "mixed", platforms: [{ platform: "linux", place: "out" }, { platform: "macos", place: "in" }] }, "every platform that serves the user counts");
  // The worker's clock does not count: a heartbeat stamped ten minutes in the past that just arrived is
  // current, and one stamped five minutes ahead lasts no longer than any other.
  say([provider("linux", true)], { beat: new Date(Date.now() - 10 * 60_000).toISOString() });
  assert.equal((await place("grok")).place, "out", "a worker clock behind does not cut the promise short");
  say([provider("linux", true)], { beat: new Date(Date.now() + 5 * 60_000).toISOString() });
  const ahead = (await placed("grok")).expiresIn;
  assert.ok(ahead > 0 && ahead <= 60_000, `a worker clock ahead does not lengthen it: ${ahead}`);
  say([provider("linux", true)], { relayVersion: undefined });
  assert.equal((await place("grok")).place, "unknown", "an orchestrator that may still fall back promises nothing");
  say([provider("linux", false)]);
  assert.equal((await place("grok")).place, "in", "without the relay the key goes in");
  say([provider("linux", true)]);
  assert.equal((await get("/settings")).codex.sandbox.place, "in", "a ChatGPT sign-in cannot go through the relay");
  db.sql.prepare("delete from settings where key = 'orchestrator'").run();
  assert.equal((await post("/settings/agent", { agent: "copilot" })).status, 200);
  assert.equal((await post("/settings/agents/copilot/key", { key: `github_pat_${"p".repeat(30)}` })).status, 400, "a token that can read GitHub profiles without Copilot Requests does not connect");
  assert.equal(db.agentReady(u.id), false);
  assert.equal((await post("/settings/agents/copilot/key", { key: `github_pat_${"g".repeat(30)}` })).status, 200);
  assert.equal((await get("/settings")).keyAgents.find((a: { id: string }) => a.id === "copilot").label, "GitHub @tobi · github_pat_g…gggg");
  assert.equal((await post("/settings/agents/copilot/logout", {})).status, 200);
  assert.equal(db.agentReady(u.id), false);
  assert.equal(db.agent(u.id)?.claude.connected, true, "removing one key leaves the others");
  assert.equal((await post("/settings/agents/claude/logout", {})).status, 200, "Claude Code has no sign-in columns to clear");
  assert.equal(db.agent(u.id)?.claude.connected, false);

  // Signing in with a device code: the orchestrator runs it and fills in the code, then the key or sign-in.
  assert.equal((await post("/settings/agents/claude/login", {})).status, 404, "Claude Code has no device-code sign-in");
  assert.equal((await post("/settings/agents/grok/login", {})).status, 409, "no orchestrator, no sign-in");
  db.setSetting("orchestrator", JSON.stringify({ kind: "ssh", parallel: 2, why: "", instance: "i", beat: new Date().toISOString() }));
  assert.equal((await post("/settings/agent", { agent: "grok" })).status, 200);
  assert.equal((await post("/settings/agents/grok/logout", {})).status, 200);
  assert.equal((await post("/settings/agents/grok/login", {})).status, 200);
  const grokRequest = () => (db.sql.prepare("select grok_login_request as request from users where id = ?").get(u.id) as { request: string | null }).request;
  const firstRequest = grokRequest();
  assert.ok(firstRequest);
  assert.equal((await post("/settings/agents/grok/login", {})).status, 200);
  assert.equal(grokRequest(), firstRequest, "a repeated login keeps the code request");
  assert.equal((await post("/settings/agents/grok/logout", {})).status, 200);
  assert.equal(grokRequest(), null, "disconnect invalidates the request");
  assert.equal((await post("/settings/agents/grok/login", {})).status, 200);
  assert.ok(grokRequest() && grokRequest() !== firstRequest, "reconnecting starts a distinct request");
  let grok = (await get("/settings")).keyAgents.find((a: { id: string }) => a.id === "grok");
  assert.deepEqual([grok.connected, grok.login.state, grok.signIn], [false, "pending", "Sign in with xAI"]);
  assert.ok(grok.steps.length >= 2, "the card says how to get a key");
  db.setKeyAgent(u.id, "grok", { login: JSON.stringify({ url: "https://accounts.x.ai/oauth2/device?user_code=AB12-CD34", code: "AB12-CD34", lines: "" }) });
  grok = (await get("/settings")).keyAgents.find((a: { id: string }) => a.id === "grok");
  assert.equal(grok.login.code, "AB12-CD34");
  // What the orchestrator writes once the code was confirmed.
  db.setKeyAgent(u.id, "grok", { auth: "sealed-auth-json", label: "xAI account t@example.com", login_state: "connected", login: null, login_request: null });
  assert.equal(db.agentReady(u.id), true, "the sign-in alone runs Grok");
  grok = (await get("/settings")).keyAgents.find((a: { id: string }) => a.id === "grok");
  assert.deepEqual([grok.connected, grok.label], [true, "xAI account t@example.com"]);
  assert.equal(JSON.stringify(grok).includes("sealed-auth-json"), false, "the sign-in never leaves the server");
  assert.equal((await post("/settings/agents/grok/logout", {})).status, 200);
  assert.equal(db.agentReady(u.id), false, "signing out removes the sign-in");
});
