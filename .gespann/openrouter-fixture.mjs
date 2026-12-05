import { once } from "node:events";
import { rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";

const origin = "https://openrouter.ai";
const api = `${origin}/api/v1`;
const testKey = "sk-or-v1-gespann-acceptance-fixture";
const socket = join(process.env.ACCEPTANCE_STATE_DIR ?? "/data", "openrouter.sock");
const actions = new Map([
  ["setup-last.txt", "prepare_demo_recipe"],
  ["suggest-last.txt", "suggest_demo_check"],
  ["repair-last.txt", "repair_demo_recipe"],
  ["last.txt", "check_demo_pr"],
]);

function model(id, name, supported_parameters, input_modalities, context_length, pricing) {
  return { id, name, supported_parameters, architecture: { input_modalities }, context_length, pricing };
}

const models = [
  // Invented fixture prices per token; these are not live OpenRouter quotes.
  model("openai/gpt-6.1-terra", "GPT-6.1 Terra (fixture)", ["tools"], ["text", "image"], 400_000, { prompt: "0.000001", input_cache_read: "0.0000001", completion: "0.000006" }),
  model("google/gemini-3.5-flash-lite", "Gemini 3.5 Flash Lite (fixture)", ["tools"], ["text", "image"], 1_000_000, { prompt: "0.00000025", input_cache_read: "0.000000025", completion: "0.0000015" }),
  model("anthropic/claude-haiku-5.5", "Claude Haiku 5.5 (fixture)", ["tools"], ["text", "image"], 200_000, { prompt: "0.000001", input_cache_read: "0.0000001", completion: "0.000005" }),
  model("deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash (fixture)", ["tools"], ["text", "image"], 128_000, { prompt: "0.0000002", input_cache_read: "0.00000002", completion: "0.0000004" }),
  model("nvidia/nemotron-3.5-super-vl:free", "Nemotron 3.5 Super VL (fixture)", ["tools"], ["text", "image"], 262_144, { prompt: "0", input_cache_read: "0", completion: "0" }),
  model("google/gemma-4-31b-it:free", "Gemma 4 31B IT (fixture)", ["tools"], ["text", "image"], 131_072, { prompt: "0", input_cache_read: "0", completion: "0" }),
  model("openai/gpt-4.1-mini", "GPT-4.1 Mini (fixture)", ["tools"], ["text", "image"], 128_000),
  model("anthropic/claude-sonnet-4", "Claude Sonnet 4 (fixture)", ["tools"], ["text", "image"], 200_000),
  model("fixture/text-only", "Text only", ["tools"], ["text"], 32_000),
  model("fixture/no-tools", "Vision without tools", [], ["text", "image"], 32_000),
];

async function reply(req) {
  const json = (body, status = 200) => ({ body, status });
  const error = (message, status) => json({ error: { message } }, status);
  if (req.method === "GET" && req.url === "/api/v1/models") return json({ data: models });
  const key = req.method === "GET" && req.url === "/api/v1/key";
  const responses = req.method === "POST" && req.url === "/api/v1/responses";
  if (!key && !responses) return error("Unknown OpenRouter fixture endpoint", 404);
  if (req.headers.authorization !== `Bearer ${testKey}`) return error("Invalid fixture key", 401);
  if (key) return json({ data: { label: "sk-or-v1-ges…fixture" } });

  const body = await text(req).then(JSON.parse).catch(() => null);
  const tool = body?.tools?.[0];
  if (typeof body?.model !== "string" || !/^[\w.-]+\/[\w.:-]+$/.test(body.model) ||
      tool?.type !== "function" || ![...actions.values()].includes(tool.name)) {
    return error("Expected a fixture action and a vendor/model", 400);
  }
  return json({
    id: "resp_acceptance_fixture",
    object: "response",
    model: body.model,
    status: "completed",
    output: [{
      id: "fc_acceptance_fixture", type: "function_call", status: "completed",
      call_id: "call_acceptance_fixture", name: tool.name, arguments: "{}",
    }],
  });
}

export async function startOpenRouterFixture() {
  rmSync(socket, { force: true });
  // The per-profile state mount also reaches the SSH host and isolated Docker sandboxes.
  const server = createServer(async (req, res) => {
    const { body, status } = await reply(req);
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  }).listen(socket);
  await once(server, "listening");
}

// The production app and Codex command both name OpenRouter's public origin. Route only
// that API to this profile's private socket, without DNS or access to the external provider.
export async function openRouterFixtureFetch(input, init = {}) {
  const url = new URL(input);
  if (url.origin !== origin || !url.pathname.startsWith("/api/v1/")) {
    throw new Error("Unexpected OpenRouter fixture URL");
  }
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath: socket, path: url.pathname + url.search,
      method: init.method, headers: Object.fromEntries(new Headers(init.headers)), signal: init.signal,
    }, async (res) => {
      try {
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) for (const item of value) headers.append(name, item);
          else if (value !== undefined) headers.append(name, value);
        }
        resolve(new Response(await text(res), { status: res.statusCode, headers }));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

export async function requestOpenRouterAction(args, job) {
  const { values } = parseArgs({
    args,
    options: { model: { type: "string", short: "m" }, config: { type: "string", short: "c", multiple: true } },
    strict: false,
  });
  const settings = (values.config ?? []).filter((entry) => typeof entry === "string");
  if (!settings.includes("model_provider=openrouter")) return;
  const settingsOverride = settings.find((entry) => entry.startsWith("model_providers.openrouter="));
  const action = actions.get(job);
  const key = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  if (!action || !key || !settingsOverride?.includes(`base_url="${api}"`) ||
      !settingsOverride.includes('env_key="OPENROUTER_API_KEY"') || !settingsOverride.includes('wire_api="responses"')) {
    throw new Error("Missing OpenRouter provider settings or sandbox key");
  }
  const response = await openRouterFixtureFetch(`${api}/responses`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({
      model: values.model, input: "Run the acceptance fixture action.",
      tools: [{ type: "function", name: action, parameters: { type: "object", properties: {} } }],
    }),
  });
  if (!response.ok) throw new Error(`Fixture OpenRouter Responses API returned HTTP ${response.status}`);
  const result = await response.json();
  const call = result.output?.[0];
  if (result.status !== "completed" || result.model !== values.model || call?.type !== "function_call" ||
      call.name !== action || call.arguments !== "{}") {
    throw new Error("Unexpected OpenRouter fixture action");
  }
  return call.name;
}
