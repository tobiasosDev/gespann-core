import type { Fetch } from "./openrouter.ts";

/**
 * Tester agents with the user's own key: Claude Code (Anthropic API key or Claude subscription token),
 * the GitHub Copilot CLI (a GitHub token that may use Copilot) and the Grok CLI (xAI API key). The key is
 * checked once here, kept sealed like a Codex sign-in, and lies in the sandbox only while a step starts
 * (`gespann agent`, src/verify/agents.ts).
 */
export const KEY_AGENTS = ["claude", "copilot", "grok"] as const;
export type KeyAgent = (typeof KEY_AGENTS)[number];

export function isKeyAgent(s: unknown): s is KeyAgent {
  return typeof s === "string" && (KEY_AGENTS as readonly string[]).includes(s);
}

export interface KeyAgentInfo {
  id: KeyAgent;
  name: string;
  /** Where the user gets a key. */
  keyUrl: string;
  /** Models to suggest; the CLI's default when none is chosen. */
  models: string[];
  /** How to get the key, step by step, for the Settings card. */
  steps: string[];
  /** The device-code sign-in's button, when the CLI has one (`copilot login`, `grok login`); null: key only. */
  signIn: string | null;
}

export const KEY_AGENT_INFO: Record<KeyAgent, KeyAgentInfo> = {
  claude: {
    id: "claude",
    name: "Claude Code",
    keyUrl: "https://console.anthropic.com/settings/keys",
    models: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"],
    steps: [
      "Claude Pro or Max: install Claude Code on your computer (npm install -g @anthropic-ai/claude-code) and run claude setup-token in a terminal.",
      "Sign in with your Claude account in the browser it opens, then paste the token it prints (sk-ant-oat…) here. Claude Code checks it when a test first runs.",
      "Or paste an Anthropic API key from the Console (sk-ant-api…); Anthropic bills it per token.",
    ],
    signIn: null,
  },
  copilot: {
    id: "copilot",
    name: "GitHub Copilot",
    keyUrl: "https://github.com/settings/personal-access-tokens/new",
    models: ["auto", "claude-sonnet-5-5", "gpt-6.1-terra"],
    steps: [
      "Easiest: Sign in with GitHub and enter the code it shows on github.com with the account that has Copilot.",
      "Or create a fine-grained token (Get a key), add the account permission Copilot Requests, and paste it here (github_pat_…). Classic tokens (ghp_) do not work with Copilot.",
    ],
    signIn: "Sign in with GitHub",
  },
  grok: {
    id: "grok",
    name: "Grok",
    keyUrl: "https://console.x.ai",
    models: ["grok-4.7", "grok-4.20-0309-reasoning", "grok-4.6"],
    steps: [
      "Easiest: Sign in with xAI and confirm the code it shows on accounts.x.ai. The tester then runs on your Grok plan.",
      "Or create an API key in the xAI Console under API Keys and paste it here (xai-…); xAI bills it per token.",
    ],
    signIn: "Sign in with xAI",
  },
};

/** Model ids of the three CLIs: letters, digits, `.`, `-`, `_`, `:` and `/`. */
export const AGENT_MODEL_RE = /^[A-Za-z0-9._:/-]{1,100}$/;

export class AgentKeyError extends Error {
  /** 400: the key is malformed or refused; 502: the provider did not answer. */
  readonly status: 400 | 502;
  constructor(status: 400 | 502, message: string) {
    super(message);
    this.status = status;
  }
}

/** The key's start and end, never the middle: enough to recognise it in Settings. */
export function shortKey(key: string): string {
  return key.length > 20 ? `${key.slice(0, 12)}…${key.slice(-4)}` : `${key.slice(0, 6)}…`;
}

async function ask(f: Fetch, who: string, url: string, headers: Record<string, string>): Promise<Response> {
  try {
    return await f(url, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new AgentKeyError(502, `${who} did not answer. Try again later.`);
  }
}

/**
 * Checks the key with its provider and returns the label Settings shows. Claude setup-token grants
 * inference, while Anthropic's read-only subscription usage endpoint requires user:profile.
 * Verify those tokens by shape here and report provider failures when Claude Code runs.
 */
export async function checkAgentKey(agent: KeyAgent, raw: string, f: Fetch = fetch): Promise<{ key: string; label: string }> {
  const key = raw.trim();
  if (agent === "claude") {
    if (/^sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{20,300}$/.test(key)) return { key, label: `Claude subscription token ${shortKey(key)}` };
    if (!/^sk-ant-api[0-9]{2}-[A-Za-z0-9_-]{20,300}$/.test(key)) throw new AgentKeyError(400, "key: an Anthropic API key starts with sk-ant-api, the token of claude setup-token with sk-ant-oat");
    const res = await ask(f, "Anthropic", "https://api.anthropic.com/v1/models?limit=1", { "x-api-key": key, "anthropic-version": "2023-06-01" });
    if (res.status === 401 || res.status === 403) throw new AgentKeyError(400, "Anthropic does not accept this key");
    if (!res.ok) throw new AgentKeyError(502, `Anthropic answered ${res.status}`);
    return { key, label: `Anthropic API key ${shortKey(key)}` };
  }
  if (agent === "copilot") {
    if (/^ghp_/.test(key)) throw new AgentKeyError(400, "key: classic tokens (ghp_) do not work with Copilot; create a fine-grained token with the permission Copilot Requests, or sign in with GitHub");
    if (!/^(gh[ou]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})$/.test(key)) throw new AgentKeyError(400, "key: a fine-grained GitHub token starts with github_pat_");
    const headers = { Authorization: `Bearer ${key}`, "User-Agent": "gespann" };
    // The CLI's read-only catalog exercises Copilot Requests and returns models for the account.
    const models = await ask(f, "GitHub Copilot", "https://api.githubcopilot.com/models", { ...headers, "Copilot-Integration-Id": "copilot-developer-cli", Accept: "application/json" });
    if (models.status === 401) throw new AgentKeyError(400, "GitHub Copilot refused this token. Sign in again or replace it with a fine-grained token that has Copilot Requests.");
    if (models.status === 403 || models.status === 404) throw new AgentKeyError(400, "This token cannot access GitHub Copilot models. Check Copilot Requests permission and whether your plan allows the Copilot CLI.");
    if (models.status === 402 || models.status === 429) throw new AgentKeyError(400, "GitHub Copilot reported a plan or quota limit. Check your plan or try again after the limit resets.");
    if (!models.ok) throw new AgentKeyError(502, `GitHub Copilot answered ${models.status}. Try again later.`);
    const list = (await models.json().catch(() => null)) as { data?: { id?: unknown; capabilities?: { type?: unknown }; policy?: { state?: unknown } }[] } | null;
    if (!Array.isArray(list?.data)) throw new AgentKeyError(502, "GitHub Copilot did not return a model list. Try again later.");
    if (!list.data.some((model) => typeof model?.id === "string" && model.capabilities?.type === "chat" && model.policy?.state !== "disabled")) {
      throw new AgentKeyError(400, "GitHub Copilot listed no available chat models. Check your Copilot plan and your organization's model policy.");
    }
    // Identity is only for the label. A working Copilot token can lack GitHub profile access.
    const res = await ask(f, "GitHub", "https://api.github.com/user", { ...headers, Accept: "application/vnd.github+json" }).catch(() => undefined);
    const body = (res?.ok ? await res.json().catch(() => null) : null) as { login?: unknown } | null;
    const login = typeof body?.login === "string" ? body.login : "";
    return { key, label: login ? `GitHub @${login} · ${shortKey(key)}` : `GitHub token ${shortKey(key)}` };
  }
  if (!/^xai-[A-Za-z0-9_-]{20,300}$/.test(key)) throw new AgentKeyError(400, "key: an xAI API key starts with xai-");
  const res = await ask(f, "xAI", "https://api.x.ai/v1/api-key", { Authorization: `Bearer ${key}` });
  if (res.status === 400 || res.status === 401 || res.status === 403) throw new AgentKeyError(400, "xAI does not accept this key");
  if (!res.ok) throw new AgentKeyError(502, `xAI answered ${res.status}`);
  const body = (await res.json().catch(() => ({}))) as { name?: unknown; api_key_blocked?: unknown; api_key_disabled?: unknown };
  if (body.api_key_blocked === true || body.api_key_disabled === true) throw new AgentKeyError(400, "xAI has blocked or disabled this key");
  const name = typeof body.name === "string" && body.name ? body.name.slice(0, 60) : "";
  return { key, label: name ? `xAI key "${name}" · ${shortKey(key)}` : `xAI key ${shortKey(key)}` };
}
