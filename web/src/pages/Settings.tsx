import { Copy, ExternalLink, Loader2 } from "lucide-react";
import { Fragment, type ReactNode, useRef, useState } from "react";
import { type AgentProvider, ago, api, type Boxes, type CodexModel, type KeyAgent, type MailSettings, type Me, type OpenRouterModel, type Settings, type SettingsSection, type Tokens } from "../api.ts";
import { ModuleSection } from "../components/ModuleSection.tsx";
import { Block, Connected, Rows, SettingsPane } from "../components/settings.tsx";
import { setHash, useHash, useResource, useTick } from "../live.ts";
import { KEPT, keptNote, placementLive, sandboxNote, withoutExpired } from "../placement.ts";
import { PageState } from "../components/states.tsx";
import { Badge, Button, cn, Field, Fold, Input, LinkButton, List, ListRow, Loading, Log, Mono, Notice, PageHeader, RadioList, type RadioOption, StickyAside } from "../components/ui.tsx";
import { MailSection } from "./Mail.tsx";
import { boxesLive, Sandboxes } from "./Sandboxes.tsx";

const codexPending = (d: Settings) => d.codex.state === "pending" || d.keyAgents.some((a) => a.login?.state === "pending");

/** Who can run the tester; `short` names the choice in the list of sections. */
const AGENTS: { id: AgentProvider; title: string; short: string; text: string }[] = [
  { id: "codex", title: "ChatGPT plan", short: "Codex", text: "Codex on your Plus, Pro or Team plan. No extra model bill." },
  { id: "openrouter", title: "OpenRouter", short: "OpenRouter", text: "Codex on any OpenRouter model with your own API key. OpenRouter bills you per token." },
  { id: "claude", title: "Claude Code", short: "Claude Code", text: "Claude Code on your Anthropic API key or your Claude Pro or Max plan." },
  { id: "copilot", title: "GitHub Copilot", short: "Copilot", text: "The Copilot CLI on your GitHub account's Copilot plan (sign in with GitHub)." },
  { id: "grok", title: "Grok", short: "Grok", text: "The Grok CLI on your Grok plan (sign in with xAI) or an xAI API key." },
];

/** The chosen agent's state, as its badge says it. */
function agentBadge(d: Settings): ReactNode {
  if (d.agent === "codex") {
    const s = d.codex.state;
    if (s === "connected") return <Badge tone="ok">connected</Badge>;
    if (s === "pending")
      return (
        <Badge tone="info" dot>
          waiting
        </Badge>
      );
    if (s === "failed") return <Badge tone="bad">failed</Badge>;
    return <Badge>not connected</Badge>;
  }
  if (d.agent === "openrouter") return d.openrouter.connected ? d.openrouter.model ? <Badge tone="ok">connected</Badge> : <Badge tone="warn">pick a model</Badge> : <Badge>not connected</Badge>;
  return d.keyAgents.find((a) => a.id === d.agent)?.connected ? <Badge tone="ok">connected</Badge> : <Badge>not connected</Badge>;
}

/** The owner can run the tester: Codex signed in, an OpenRouter key with a model, or a key agent connected. */
export const agentReady = (d: Settings) =>
  d.agent === "codex" ? d.codex.state === "connected" : d.agent === "openrouter" ? d.openrouter.connected && !!d.openrouter.model : !!d.keyAgents.find((a) => a.id === d.agent)?.connected;

/** Runs a request with a busy flag and an error line, then reloads; true when it worked. */
function useAction(reload: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, setError: (e: string | null) => void) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
      await reload();
    }
  };
  return { busy, run };
}

/** A request's error under the block it belongs to. */
function Failed({ error }: { error: string | null }) {
  return error ? (
    <Notice tone="bad" className="mt-2">
      {error}
    </Notice>
  ) : null;
}

/** A link inside a sentence of help text. */
function HelpLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="text-foreground underline underline-offset-2 hover:text-info" href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

/** A device code to type on the provider's page, with copy and open buttons. */
function DeviceCode({ code, url, urlLabel, note, intro }: { code: string; url: string | null; urlLabel: string; note: string; intro: string }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <span className="w-full text-body text-muted-foreground">{intro}</span>
      <Mono className="rounded-md border border-dashed border-info/60 bg-info-soft px-3 py-1.5 text-title tracking-widest text-info">{code}</Mono>
      <Button variant="ghost" size="sm" onClick={() => void navigator.clipboard.writeText(code)}>
        <Copy className="size-3.5" /> Copy
      </Button>
      {url && (
        <LinkButton href={url} target="_blank" rel="noreferrer" size="sm" variant="outline">
          {urlLabel} <ExternalLink className="size-3.5" />
        </LinkButton>
      )}
      <span className="w-full text-small text-muted-foreground">{note}</span>
    </div>
  );
}

/** The account row once connected: what is connected and the button to remove it. */
function AccountRow({ label, note, button, busy, onRemove }: { label: string; note: string; button: string; busy: boolean; onRemove: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3 px-4 py-3.5">
      <Connected />
      <div className="min-w-0 flex-1">
        <p className="font-medium break-words">{label}</p>
        <p className="text-small text-muted-foreground">{note}</p>
      </div>
      <Button size="sm" variant="danger" disabled={busy} onClick={onRemove}>
        {button}
      </Button>
    </div>
  );
}

/** Waiting for a sign-in sandbox or a provider's code. */
function Preparing({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-center gap-2 text-body text-muted-foreground">
      <Loader2 className="size-4 animate-spin motion-reduce:animate-none" /> {children}
    </p>
  );
}

/* ---------------------------------------------------------------- Codex */

/** A model's benchmark facts: judged right, and credits per PR or its price next to the recommended model. */
function modelFacts(m: CodexModel, recommended: CodexModel | undefined): string {
  if (m.bench) {
    const credits = m.bench.credits < 1 ? m.bench.credits.toFixed(2) : m.bench.credits.toFixed(1);
    return `${m.bench.right} of ${m.bench.of} judged right · ${credits} credits per PR`;
  }
  if (!recommended) return "not tested";
  const r = recommended.rates;
  const ratios = [m.rates.input / r.input, m.rates.cached / r.cached, m.rates.output / r.output].map((x) => Math.round(x));
  const lo = Math.min(...ratios);
  const hi = Math.max(...ratios);
  return `not tested · token price ${lo === hi ? lo : `${lo}–${hi}`}× ${recommended.name}`;
}

/** The radio that opens the field for a model id the list does not have. */
const CUSTOM = " custom"; // saved model ids are trimmed, so none starts with a space

function CodexSettings({ d, reload }: { d: Settings; reload: () => Promise<void> }) {
  const c = d.codex;
  const { busy, run } = useAction(reload);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [customDraft, setCustomDraft] = useState<string | null>(null);
  // A row pick shows at once and saves in order, so quick arrow presses end on the last pick.
  const [picked, setPicked] = useState<string | null>(null);
  const known = c.models.some((m) => m.id === c.model);
  const isCustom = customOpen || (picked === null && !!c.model && !known);
  const customValue = customDraft ?? (c.model && !known ? c.model : "");
  const recommended = c.models.find((m) => m.recommended);
  const saves = useRef({ tail: Promise.resolve() as Promise<unknown>, n: 0 });
  const selected = picked ?? c.model ?? "";
  /** Saves after the saves still on their way; only the newest one reloads, clears the pick and reports. */
  const queue = (model: string, done?: () => void) => {
    setModelError(null);
    const n = ++saves.current.n;
    const last = () => n === saves.current.n;
    let ok = false;
    saves.current.tail = saves.current.tail
      .then(() => api("/settings/codex/model", { model }))
      .then(
        () => void (ok = true),
        (err: Error) => last() && setModelError(err.message),
      )
      .then(async () => {
        if (!last()) return;
        await reload();
        if (!last()) return;
        setPicked(null);
        if (ok) done?.();
      });
  };
  const pick = (id: string) => {
    if (id === CUSTOM) {
      setCustomOpen(true);
      setCustomDraft(c.model ?? "");
      setModelError(null);
      return;
    }
    setCustomOpen(false);
    setCustomDraft(null);
    setPicked(id);
    queue(id);
  };
  /** A typed model id; on an error it stays in the field. */
  const saveCustom = (next: string) =>
    queue(next, () => {
      if (!next || c.models.some((m) => m.id === next)) setCustomOpen(false);
      setCustomDraft(null);
    });
  const options: RadioOption<string>[] = [
    ...c.models.map((m) => ({
      value: m.id,
      label: (
        <span className="flex flex-wrap items-baseline gap-x-2.5">
          {m.name}
          {m.recommended && <span className="text-small font-normal text-ok">recommended</span>}
        </span>
      ),
      description: m.note ? <span className="text-warn">{m.note}</span> : undefined,
      aside: modelFacts(m, recommended),
    })),
    { value: "", label: "Codex default" },
    { value: CUSTOM, label: "Another model id", description: "Type a model id the list does not have." },
  ];
  return (
    <>
      <Block title={c.endpoint ? "Model endpoint" : "ChatGPT account"}>
        <Rows>
          {c.endpoint ? (
            <div className="flex flex-wrap items-center gap-3 px-4 py-3.5">
              <Connected />
              <div className="min-w-0 flex-1">
                <p className="font-medium break-words">Own endpoint</p>
                <p className="text-small text-muted-foreground">Codex runs against the Responses API endpoint this instance was started with (CODEX_BASE_URL). No ChatGPT sign-in needed.{c.sandbox && ` ${sandboxNote(c.sandbox, "its key")}`}</p>
              </div>
            </div>
          ) : c.state === "connected" ? (
            <AccountRow label={c.account ?? "ChatGPT"} note={keptNote(c.sandbox, "this sign-in")} button="Disconnect" busy={busy} onRemove={() => void run(() => api("/settings/codex/logout", {}), setAccountError)} />
          ) : (
            <div className="space-y-3 px-4 py-4">
              {c.state === "pending" &&
                (c.login?.code ? (
                  <DeviceCode
                    intro="Open the link, sign in with your ChatGPT account and enter this code:"
                    code={c.login.code}
                    url={c.login.url ?? "https://auth.openai.com/codex/device"}
                    urlLabel="Open auth.openai.com"
                    note="Code refused? Enable device code login in ChatGPT → Settings → Security. The code expires after 15 minutes."
                  />
                ) : (
                  <Preparing>Starting a sign-in sandbox and asking OpenAI for a code (about a minute)…</Preparing>
                ))}
              {c.state === "failed" && c.login?.lines && <Log text={c.login.lines} className="border-bad/40 text-bad" />}
              {c.state !== "pending" && (
                <>
                  <p className="text-body text-muted-foreground">Sign in once with your ChatGPT account. {KEPT}</p>
                  <Button disabled={busy} onClick={() => void run(() => api("/settings/codex/login", {}), setAccountError)}>
                    Connect ChatGPT plan
                  </Button>
                </>
              )}
            </div>
          )}
        </Rows>
        <Failed error={accountError} />
      </Block>
      {/* The model list helps once a plan is connected; before that it is seven rows of numbers between a beginner and the Connect button. */}
      {(c.endpoint || c.state === "connected") && (
        <Block title="Model" aside="For all projects, unless a project sets its own in Setup">
          {/* Not disabled while a pick saves: that would drop the focus between two arrow presses. */}
          <RadioList label="Codex model" options={options} value={isCustom ? CUSTOM : selected} onChange={pick} />
          {isCustom && (
            <form
              className="mt-3 flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                saveCustom(customValue.trim());
              }}
            >
              <Field label="Custom Codex model" className="max-w-64 flex-1 basis-48">
                <Input className="font-mono" placeholder="e.g. gpt-6.2-sol" value={customValue} onChange={(e) => setCustomDraft(e.target.value)} maxLength={80} />
              </Field>
              <Button type="submit" disabled={busy || !customValue.trim() || customValue.trim() === c.model}>
                Save
              </Button>
              {(customOpen || customDraft !== null) && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    // Drops only the draft; a saved custom model stays until another row is picked.
                    setCustomOpen(false);
                    setCustomDraft(null);
                  }}
                >
                  Cancel
                </Button>
              )}
            </form>
          )}
          <Failed error={modelError} />
          <Fold title="How we compared the models" className="mt-3">
            <p className="px-4 py-3 text-small text-muted-foreground">
              Credits: what one test PR of a small app cost in our benchmark, at OpenAI's Codex rates; bigger apps use more. A cheaper model leaves more of your plan's usage limits for other work. For a model we have not tested, the list shows its token price as a multiple of the recommended model's.{" "}
              <HelpLink href="https://github.com/tobiasosDev/gespann-core/blob/main/docs/models.md">The benchmark</HelpLink>
            </p>
          </Fold>
        </Block>
      )}
    </>
  );
}

/* ----------------------------------------------------------- OpenRouter */

/**
 * A test PR in our benchmark (docs/models.md): about 406k input tokens, 90 % of them cached, and 3k
 * output tokens. Real apps with longer flows use more; the ratio between models roughly holds.
 */
const TEST_TOKENS = { input: 40_600, cached: 365_400, output: 3_000 };

/** "≈ $0.07 per test · $1 / $5 per 1M tokens", or "free". */
function priceLabel(m: OpenRouterModel): string {
  if (!m.price) return "price set by OpenRouter";
  if (m.price.input === 0 && m.price.output === 0) return "free";
  const perTest = (TEST_TOKENS.input * m.price.input + TEST_TOKENS.cached * m.price.cached + TEST_TOKENS.output * m.price.output) / 1_000_000;
  const usd = (n: number) => `$${Math.round(n * 100) / 100}`;
  return `${perTest < 0.01 ? "< $0.01" : `≈ $${perTest.toFixed(2)}`} per test · ${usd(m.price.input)} in / ${usd(m.price.output)} out per 1M tokens`;
}

/** "200k" or "1M" tokens of context. */
const contextLabel = (n: number) => (n >= 1_000_000 ? `${Math.round(n / 100_000) / 10}M` : `${Math.round(n / 1000)}k`);

/** One group of OpenRouter models to pick from; a pick fills the model field. */
function ModelPicks({ title, note, models, current, onPick }: { title: string; note?: string; models: OpenRouterModel[]; current: string; onPick: (id: string) => void }) {
  if (!models.length) return null;
  return (
    <div className="space-y-1.5">
      <p className="text-small font-medium">{title}</p>
      {note && <p className="text-small text-muted-foreground">{note}</p>}
      <RadioList
        label={title}
        value={current}
        onChange={onPick}
        options={models.map((m) => ({
          value: m.id,
          label: m.name.replace(/^[^:]+:\s*/, ""),
          description: (
            <>
              <span className="block font-mono break-all">{m.id}</span>
              <span className="block">
                {priceLabel(m)}
                {m.context ? ` · ${contextLabel(m.context)} context` : ""}
              </span>
            </>
          ),
        }))}
      />
    </div>
  );
}

function OpenRouterSettings({ d, reload }: { d: Settings; reload: () => Promise<void> }) {
  const o = d.openrouter;
  const models = useResource<{ models: OpenRouterModel[] }>("/settings/openrouter/models");
  const { busy, run } = useAction(reload);
  const [key, setKey] = useState("");
  const [modelDraft, setModelDraft] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const model = modelDraft ?? o.model ?? "";
  const list = models.data?.models ?? [];
  return (
    <>
      <Block title="OpenRouter key">
        <Rows>
          {o.connected ? (
            <AccountRow label={o.label ?? "OpenRouter key"} note={keptNote(o.sandbox, "this key", o.sandbox?.place === "out" ? "" : "Handed to the agent outside the commands it runs.")} button="Remove key" busy={busy} onRemove={() => void run(() => api("/settings/openrouter/logout", {}), setKeyError)} />
          ) : (
            <form
              className="flex flex-wrap items-center gap-2 px-4 py-4"
              onSubmit={(e) => {
                e.preventDefault();
                void run(() => api("/settings/openrouter/key", { key: key.trim() }), setKeyError).then((saved) => {
                  if (saved) setKey("");
                }).catch(reportError);
              }}
            >
              <Input type="password" aria-label="OpenRouter API key" autoComplete="off" className="max-w-sm font-mono" placeholder="sk-or-v1-…" value={key} onChange={(e) => setKey(e.target.value)} />
              <Button type="submit" size="sm" disabled={busy || !key.trim()}>
                {busy ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" /> : null} Connect
              </Button>
              <LinkButton href="https://openrouter.ai/settings/keys" target="_blank" rel="noreferrer" size="sm" variant="ghost">
                Create a key <ExternalLink className="size-3.5" />
              </LinkButton>
            </form>
          )}
        </Rows>
        <Failed error={keyError} />
      </Block>
      <Block title="Model" aside="Required. For all projects, unless a project sets its own in Setup">
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => api("/settings/openrouter/model", { model: model.trim() }), setModelError).then((saved) => {
              if (saved) setModelDraft(null);
            }).catch(reportError);
          }}
        >
          <Input aria-label="OpenRouter model" className="max-w-sm font-mono" placeholder="vendor/model" value={model} onChange={(e) => setModelDraft(e.target.value)} maxLength={160} spellCheck={false} autoComplete="off" />
          <Button type="submit" size="sm" disabled={busy || model.trim() === (o.model ?? "")}>
            Save
          </Button>
        </form>
        <Failed error={modelError} />
        <p className="mt-2.5 text-small text-muted-foreground">
          Any OpenRouter model id that calls tools and reads images (the tester runs commands and looks at screenshots).{" "}
          <HelpLink href="https://openrouter.ai/models?fmt=table&input_modalities=image&supported_parameters=tools">All matching models</HelpLink>
        </p>
        {models.error && (
          <Notice tone="warn" className="mt-2">
            Could not load OpenRouter's models: {models.error}. You can still type a model id.
          </Notice>
        )}
        {list.length > 0 && (
          // Open while no model is saved: then the suggestions are the quickest way to one.
          <Fold title="Suggested models" meta={`${list.length} models`} defaultOpen={!o.model} className="mt-4">
            <div className="space-y-5 px-4 py-4">
              <p className="text-small text-muted-foreground">Suggestions only: we have not tested any of these models through OpenRouter ourselves. Per test is an estimate for a small PR; a real app with longer flows costs more. A pick fills the field above; Save keeps it.</p>
              <ModelPicks title="Vision models" models={list.filter((m) => m.kind === "vision")} current={model.trim()} onPick={setModelDraft} />
              <ModelPicks
                title="Free models"
                note="No cost on your key, but OpenRouter allows free models only a few requests per minute and per day, and a test makes many. Runs may stop halfway: fine for trying gespann, not for every PR."
                models={list.filter((m) => m.kind === "free")}
                current={model.trim()}
                onPick={setModelDraft}
              />
            </div>
          </Fold>
        )}
      </Block>
    </>
  );
}

/* ------------------------------------------------- Claude Code, Copilot, Grok */

function KeyAgentSettings({ a, reload }: { a: KeyAgent; reload: () => Promise<void> }) {
  const { busy, run } = useAction(reload);
  const [key, setKey] = useState("");
  const [modelDraft, setModelDraft] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const model = modelDraft ?? a.model ?? "";
  const base = `/settings/agents/${a.id}`;
  const login = a.login;
  return (
    <>
      <Block title={`${a.name} account`}>
        <Rows>
          {a.connected ? (
            <AccountRow label={a.label ?? `${a.name} key`} note={keptNote(a.sandbox, login?.state === "connected" ? "this sign-in" : "this key")} button={login?.state === "connected" ? "Sign out" : "Remove key"} busy={busy} onRemove={() => void run(() => api(`${base}/logout`, {}), setKeyError)} />
          ) : (
            <div className="space-y-3 px-4 py-4">
              <ol className="list-decimal space-y-1 pl-5 text-body text-muted-foreground">
                {a.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
              {a.signIn && login?.state === "pending" ? (
                login.code ? (
                  <DeviceCode intro="Open the page and enter this code:" code={login.code} url={login.url} urlLabel="Open page" note="The code expires after 15 minutes. This page updates by itself once you confirmed it." />
                ) : (
                  <Preparing>Preparing the sign-in…</Preparing>
                )
              ) : (
                a.signIn && (
                  <Button disabled={busy} onClick={() => void run(() => api(`${base}/login`, {}), setKeyError)}>
                    {a.signIn}
                  </Button>
                )
              )}
              {login?.state === "failed" && login.lines && <Log text={login.lines} className="border-bad/40 text-bad" />}
              <p className="text-body text-muted-foreground">{a.signIn ? "Or paste a key or token:" : "Paste the token or key:"}</p>
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(() => api(`${base}/key`, { key: key.trim() }), setKeyError).then((saved) => {
                    if (saved) setKey("");
                  }).catch(reportError);
                }}
              >
                <Input type="password" aria-label={`${a.name} key`} autoComplete="off" className="max-w-sm font-mono" value={key} onChange={(e) => setKey(e.target.value)} />
                <Button type="submit" size="sm" disabled={busy || !key.trim()}>
                  {busy ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" /> : null} Connect
                </Button>
                <LinkButton href={a.keyUrl} target="_blank" rel="noreferrer" size="sm" variant="ghost">
                  Get a key <ExternalLink className="size-3.5" />
                </LinkButton>
              </form>
            </div>
          )}
        </Rows>
        <Failed error={keyError} />
      </Block>
      <Block title="Model" aside="Optional. For all projects, unless a project sets its own in Setup">
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => api(`${base}/model`, { model: model.trim() }), setModelError).then((saved) => {
              if (saved) setModelDraft(null);
            }).catch(reportError);
          }}
        >
          <Input aria-label={`${a.name} model`} list={`${a.id}-models`} className="max-w-sm font-mono" placeholder={`${a.name}'s default`} value={model} onChange={(e) => setModelDraft(e.target.value)} maxLength={100} />
          <datalist id={`${a.id}-models`}>
            {a.models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <Button type="submit" size="sm" disabled={busy || model.trim() === (a.model ?? "")}>
            Save
          </Button>
        </form>
        <Failed error={modelError} />
        <p className="mt-2.5 text-small text-muted-foreground">Empty uses {a.name}'s default model. The tester needs a model that calls tools and reads screenshots.</p>
      </Block>
    </>
  );
}

/* ---------------------------------------------------------------- Agent */

function AgentSection({ d, reload }: { d: Settings; reload: () => Promise<void> }) {
  const { busy, run } = useAction(reload);
  const [failed, setFailed] = useState<string | null>(null);
  const keyAgent = d.keyAgents.find((a) => a.id === d.agent);
  return (
    <SettingsPane title="Agent" lead="The tester, the environment setup and the fixes run in this agent. It applies to all your projects.">
      <Block title="Who runs the tester">
        <RadioList
          label="Agent provider"
          value={d.agent}
          disabled={busy}
          onChange={(agent) => void run(() => api("/settings/agent", { agent }), setFailed)}
          options={AGENTS.map((o) => ({ value: o.id, label: o.title, description: o.text, aside: d.agent === o.id ? agentBadge(d) : undefined }))}
        />
        <Failed error={failed} />
      </Block>
      {keyAgent ? (
        <KeyAgentSettings key={keyAgent.id} a={keyAgent} reload={reload} />
      ) : d.agent === "openrouter" ? (
        <OpenRouterSettings d={d} reload={reload} />
      ) : (
        <CodexSettings d={d} reload={reload} />
      )}
    </SettingsPane>
  );
}

/* --------------------------------------------------------- Agent access */

/** How to add gespann to each coding agent, each under its name. */
function Commands({ items }: { items: { name: string; text: string }[] }) {
  return (
    <div className="space-y-1">
      {items.map((i) => (
        <Fragment key={i.name}>
          <span className="text-small text-muted-foreground">{i.name}</span>
          <Log text={i.text} />
        </Fragment>
      ))}
    </div>
  );
}

/** Cursor reads remote MCP servers from .cursor/mcp.json (one project) or ~/.cursor/mcp.json (every project). */
const cursorJson = (url: string, headers?: Record<string, string>) => JSON.stringify({ mcpServers: { gespann: { url, ...(headers ? { headers } : {}) } } }, null, 2);

/** Agent sign-ins and personal tokens for the MCP endpoint, and how to connect Claude Code, Codex, Cursor or another MCP client. */
function AgentAccess() {
  const { data, reload } = useResource<Tokens>("/tokens");
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  if (!data) return <PageState path="/tokens" what="your access tokens" inline />;
  const act = async (f: () => Promise<void>) => {
    setBusy(true);
    setFailed(null);
    try {
      await f();
    } catch (err) {
      setFailed((err as Error).message);
    } finally {
      setBusy(false);
      await reload();
    }
  };
  const token = fresh ?? "<token>";
  const signIn = [
    { name: "Claude Code", text: `claude mcp add --transport http gespann ${data.mcpUrl}\n\n# then in Claude Code: /mcp → gespann → Authenticate` },
    { name: "Codex", text: `codex mcp add gespann --url ${data.mcpUrl}\ncodex mcp login gespann` },
    { name: "Cursor: .cursor/mcp.json in your project, or ~/.cursor/mcp.json", text: cursorJson(data.mcpUrl) },
  ];
  const withToken = [
    { name: "Claude Code", text: `claude mcp add --transport http gespann ${data.mcpUrl} --header "Authorization: Bearer ${token}"` },
    { name: "Codex", text: `export GESPANN_TOKEN=${token}\n\n# ~/.codex/config.toml\n[mcp_servers.gespann]\nurl = "${data.mcpUrl}"\nbearer_token_env_var = "GESPANN_TOKEN"` },
    { name: "Cursor (set GESPANN_TOKEN in your shell first)", text: cursorJson(data.mcpUrl, { Authorization: "Bearer ${env:GESPANN_TOKEN}" }) },
    { name: "Any other MCP client", text: `URL:    ${data.mcpUrl}\nHeader: Authorization: Bearer ${token}` },
  ];
  if (data.lite)
    return (
      <SettingsPane title="Agent access" lead="gespann lite answers only on this machine, so the MCP endpoint needs no sign-in and no token. Your agent calls verify to test a branch and reads the result with get_run.">
        <Block title="Connect your coding agent">
          <Commands
            items={[
              { name: "Claude Code", text: `claude mcp add --transport http gespann ${data.mcpUrl}` },
              { name: "Codex", text: `codex mcp add gespann --url ${data.mcpUrl}` },
              { name: "Cursor: .cursor/mcp.json in your project, or ~/.cursor/mcp.json", text: cursorJson(data.mcpUrl) },
            ]}
          />
        </Block>
      </SettingsPane>
    );
  return (
    <SettingsPane
      title="Agent access"
      lead="Lets your coding agent (Claude Code, Codex, Cursor or any MCP client) read each verdict, fix what the tester found, rerun a pull request and set gespann up for you."
      moreTitle="What a connected agent can do"
      more={
        <>
          <p>It reads status, issues, the review text, screenshots and recordings. It can rerun a pull request (at most 3 times per commit) and set gespann up for you: add a repository, start your tester sign-in, prepare a project, turn PR testing on.</p>
          <p>It cannot turn testing off, cancel or approve anything, never sees a key, and sees only the projects you see. One exception: when it adds or prepares a project you manage that has no approved key list yet, the list that setup saves counts as approved by you.</p>
        </>
      }
    >
      {data.tokens.length > 0 && (
        <Block title="Connected">
          <List label="Connected agents">
            {data.tokens.map((t) => (
              <ListRow
                key={t.id}
                stack
                end={
                  <Button size="sm" variant="danger" disabled={busy} onClick={() => void act(async () => void (await api(`/tokens/${t.id}/revoke`, {})))}>
                    Revoke
                  </Button>
                }
              >
                <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="font-medium">{t.name}</span>
                  {t.client ? <Badge tone="info">signed in</Badge> : <Mono className="text-muted-foreground">gsp_…{t.hint}</Mono>}
                </span>
                <span className="block text-small text-muted-foreground">
                  {t.client ? "connected" : "created"} {ago(t.created)}, {t.last_used ? `used ${ago(t.last_used)}` : "never used"}
                </span>
              </ListRow>
            ))}
          </List>
        </Block>
      )}
      {failed && <Notice tone="bad">{failed}</Notice>}
      <Block title="Add gespann to your agent">
        <p className="mb-3 text-body text-muted-foreground">It opens this site in your browser; you allow it once and are connected, no token to copy. Any other client that speaks MCP over HTTP with OAuth connects to {data.mcpUrl} the same way.</p>
        <Commands items={signIn} />
      </Block>
      <Fold title="Use a token instead (CI, scripts, agents without OAuth)" open={fresh ? true : undefined}>
        <div className="space-y-3 px-4 py-4">
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void act(async () => {
                const r = await api<{ token: string }>("/tokens", { name });
                setFresh(r.token);
                setName("");
              });
            }}
          >
            <Field label="Token name" className="max-w-64 flex-1 basis-48">
              <Input placeholder="e.g. CI" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
            </Field>
            <Button type="submit" disabled={busy}>
              Create token
            </Button>
          </form>
          {fresh && (
            <div className="flex flex-wrap items-center gap-3 rounded-md border border-dashed border-info/60 bg-info-soft px-3 py-2">
              <span className="w-full text-small text-info">Copy it now; it is shown only once.</span>
              <Mono className="break-all">{fresh}</Mono>
              <Button variant="ghost" size="sm" onClick={() => void navigator.clipboard.writeText(fresh)}>
                <Copy className="size-3.5" /> Copy
              </Button>
            </div>
          )}
          <Commands items={withToken} />
        </div>
      </Fold>
    </SettingsPane>
  );
}

/* -------------------------------------------------------- Issue trackers */

/** What both trackers do with an issue a PR names. */
const TRACKER_GOAL = "The goal of each issue appears in the PR comment, which is public on a public repository. Used for all your projects.";

/** Linear: issues a PR names (branch, title, "Fixes ENG-123") set its goal like GitHub issues do. */
function LinearSection({ linear, lite, reload }: { linear: Settings["linear"]; lite: boolean; reload: () => Promise<void> }) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const act = async (path: string, body: unknown) => {
    setBusy(true);
    setFailed(null);
    try {
      await api(path, body);
      setKey("");
    } catch (err) {
      setFailed((err as Error).message);
    } finally {
      setBusy(false);
      await reload();
    }
  };
  const w = linear.workspace;
  return (
    <SettingsPane
      title="Linear"
      lead={lite ? "gespann lite does not read Linear issues yet: a local run reads Jira issues only. Linear works for pull requests on the hosted service." : "The tester reads the Linear issue a pull request names and checks that the PR does what it asks."}
      action={w ? <Badge tone="ok">connected</Badge> : <Badge>off</Badge>}
      more={
        <>
          <p>A PR names an issue with ENG-123 in its branch or title, or Fixes ENG-123 in its description, as for GitHub issues.</p>
          <p>{TRACKER_GOAL}</p>
        </>
      }
    >
      <Block title="Workspace">
        {w ? (
          <Rows>
            <div className="flex flex-wrap items-center gap-3 px-4 py-3">
              <Connected />
              <span className="font-medium">{w.name}</span>
              <Mono className="text-muted-foreground">linear.app/{w.urlKey}</Mono>
              <Button size="sm" variant="danger" className="ml-auto" disabled={busy} onClick={() => void act("/settings/linear/disconnect", {})}>
                Disconnect
              </Button>
            </div>
          </Rows>
        ) : (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void act("/settings/linear", { key });
            }}
          >
            <Field label="Linear API key" hint="A personal API key with read access is enough. gespann keeps it encrypted and only reads the issues a PR names." className="w-full max-w-sm">
              <Input type="password" autoComplete="off" className="font-mono" placeholder="lin_api_…" value={key} onChange={(e) => setKey(e.target.value)} />
            </Field>
            <div className="flex w-full flex-wrap items-center gap-2">
              <Button type="submit" disabled={busy || !key.trim()}>
                {busy ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" /> : null} Connect Linear
              </Button>
              <LinkButton href="https://linear.app/settings/account/security" target="_blank" rel="noreferrer" size="sm" variant="ghost">
                Create a key <ExternalLink className="size-3.5" />
              </LinkButton>
            </div>
          </form>
        )}
        <Failed error={failed} />
      </Block>
    </SettingsPane>
  );
}

/** Jira, in the cloud or self-hosted: issues a PR names (branch, title, "Fixes ENG-123") set its goal like GitHub issues do. */
function JiraSection({ jira, lite, reload }: { jira: Settings["jira"]; lite: boolean; reload: () => Promise<void> }) {
  const [url, setUrl] = useState("");
  const [user, setUser] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const act = async (path: string, body: unknown) => {
    setBusy(true);
    setFailed(null);
    try {
      await api(path, body);
      setToken("");
    } catch (err) {
      setFailed((err as Error).message);
    } finally {
      setBusy(false);
      await reload();
    }
  };
  const cloud = /\.atlassian\.net(\/|$)/i.test(url.replace(/^https?:\/\//i, ""));
  const s = jira.site;
  return (
    <SettingsPane
      title="Jira"
      lead={
        lite
          ? "The tester reads the Jira issue a branch names and checks that the change does what it asks. Jira Cloud and self-hosted Jira both work."
          : "The tester reads the Jira issue a pull request names and checks that the PR does what it asks. Jira Cloud and self-hosted Jira both work."
      }
      action={s ? <Badge tone="ok">connected</Badge> : <Badge>off</Badge>}
      more={
        lite ? (
          <p>A local run names an issue with ENG-123 in its branch name or in the first line of the verify summary, or with Fixes ENG-123 further down the summary. Every Jira project this account can read counts; nothing leaves this machine except to the tester. Self-hosted means Jira Server or Data Center, also inside your company network. On Jira Cloud, a Confluence page the issue links counts too: the tester reads it as the issue's spec.</p>
        ) : (
          <>
            <p>A PR names an issue with ENG-123 in its branch or title, or Fixes ENG-123 in its description, as for GitHub issues. Self-hosted means Jira Server or Data Center. On Jira Cloud, a Confluence page the issue links counts too: the tester reads it as the issue's spec.</p>
            <p>{TRACKER_GOAL}</p>
          </>
        )
      }
    >
      <Block title="Site">
        {s ? (
          <Rows>
            <div className="flex flex-wrap items-center gap-3 px-4 py-3">
              <Connected />
              <span className="font-medium">{s.title}</span>
              <Mono className="text-muted-foreground">{s.url.replace(/^https?:\/\//, "")}</Mono>
              <span className="text-small text-muted-foreground">
                {s.deployment === "Cloud" ? "Jira Cloud" : "Jira Server / Data Center"} · as {s.user}
              </span>
              <Button size="sm" variant="danger" className="ml-auto" disabled={busy} onClick={() => void act("/settings/jira/disconnect", {})}>
                Disconnect
              </Button>
            </div>
          </Rows>
        ) : (
          <form
            className="flex max-w-xl flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void act("/settings/jira", { url, user, token });
            }}
          >
            <Field label="Jira address" hint={lite ? "Must be reachable from this machine." : "Must be reachable from the internet over https, or run gespann yourself inside your network."}>
              <Input autoComplete="off" className="font-mono" placeholder="https://acme.atlassian.net or https://jira.acme.com" value={url} onChange={(e) => setUrl(e.target.value)} />
            </Field>
            <Field label="Jira user" hint={cloud ? "The email of your Atlassian account." : "Leave it empty for a personal access token (Profile → Personal Access Tokens), or give a username with its password."}>
              <Input autoComplete="off" placeholder={cloud ? "Email of your Atlassian account" : "Username (leave empty for a personal access token)"} value={user} onChange={(e) => setUser(e.target.value)} />
            </Field>
            <Field label="Jira token" hint={`Read access is enough. gespann keeps it encrypted and only reads the issues ${lite ? "a branch" : "a PR"} names and the Confluence pages they link.`}>
              <Input type="password" autoComplete="off" className="font-mono" placeholder={cloud ? "API token" : "Personal access token or password"} value={token} onChange={(e) => setToken(e.target.value)} />
            </Field>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" disabled={busy || !url.trim() || !token.trim() || (cloud && !user.trim())}>
                {busy ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" /> : null} Connect Jira
              </Button>
              {cloud && (
                <LinkButton href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank" rel="noreferrer" size="sm" variant="ghost">
                  Create an API token <ExternalLink className="size-3.5" />
                </LinkButton>
              )}
            </div>
          </form>
        )}
        <Failed error={failed} />
      </Block>
    </SettingsPane>
  );
}

/* ----------------------------------------------------------------- Page */

type Item = { id: string; title: string; value?: ReactNode };

/**
 * The sections, grouped by what they are for. Beside the open section from `md` up (it stays in view
 * while the section scrolls); above it on phones, as a row of short links that wraps.
 */
function SectionList({ groups, current }: { groups: { title: string; items: Item[] }[]; current: string }) {
  return (
    <nav aria-label="Settings" className="flex flex-wrap gap-1 md:block md:space-y-5">
      {groups.map((g) => (
        <div key={g.title} className="contents md:block">
          <p className="hidden px-2.5 pb-1 text-small text-muted-foreground md:block">{g.title}</p>
          {g.items.map((it) => (
            <a
              key={it.id}
              href={`#${it.id}`}
              aria-current={it.id === current ? "page" : undefined}
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                e.preventDefault();
                setHash(it.id);
                window.scrollTo(0, 0);
              }}
              className={cn(
                "relative flex min-h-11 items-center gap-2.5 rounded-md border px-3 text-body md:min-h-9 md:border-transparent md:px-2.5",
                it.id === current ? "ui-current border-border bg-accent font-medium text-foreground" : "border-border text-muted-foreground hover:bg-accent/60 hover:text-foreground",
              )}
            >
              <span className="min-w-0 truncate">{it.title}</span>
              {it.value !== undefined && <span className="ml-auto hidden shrink-0 items-center gap-1.5 text-small font-normal whitespace-nowrap text-muted-foreground md:inline-flex">{it.value}</span>}
            </a>
          ))}
        </div>
      ))}
    </nav>
  );
}

const Dot = ({ tone }: { tone: "info" | "warn" }) => <span className={cn("size-1.5 rounded-full", tone === "info" ? "bg-info" : "bg-warn")} aria-hidden="true" />;

/** The built-in sections; a server module adds its own (`#plan`, …). */
const BUILT_IN = ["agent", "access", "linear", "jira", "sandboxes", "mail"];

/** Settings: a list of sections, one open at a time. `/settings#<id>` opens one (`#plan`, `#sandboxes`, `#mail`, …); the agent opens by default. */
export function SettingsPage() {
  const hash = useHash();
  const { data: answer, okSent, reload } = useResource<Settings>("/settings", codexPending, 3000);
  // While a place rests on a heartbeat: asked again every 15 s, and judged against the clock every second.
  useResource<Settings>("/settings", placementLive, 15_000);
  useTick(!!answer && placementLive(answer));
  const data = answer && withoutExpired(answer, okSent, performance.now());
  const modules = useResource<{ sections: SettingsSection[]; error?: string }>("/settings/sections");
  const boxes = useResource<Boxes>("/boxes", boxesLive, 5000).data;
  const tokens = useResource<Tokens>("/tokens").data;
  const lite = !!useResource<Me>("/me").data?.lite;
  const mail = useResource<MailSettings>("/settings/mail").data;
  if (!data) return <PageState path="/settings" what="your settings" />;
  const sections = modules.data?.sections ?? [];
  const problem = modules.error ?? modules.data?.error;
  const agent = AGENTS.find((a) => a.id === data.agent);
  const groups: { title: string; items: Item[] }[] = [
    {
      title: "Tester & AI accounts",
      items: [
        {
          id: "agent",
          title: "Agent",
          value: agentReady(data) ? (
            agent?.short
          ) : (
            <>
              <Dot tone="warn" />
              {agent?.short}
            </>
          ),
        },
        { id: "access", title: "Agent access", value: tokens ? (tokens.tokens.length ? `${tokens.tokens.length} connected` : "none") : undefined },
      ],
    },
  ];
  // A server module's sections: the plan, its usage and billing on a hosted instance.
  if (sections.length) groups.push({ title: "Account & billing", items: sections.map((s) => ({ id: s.id, title: s.title, value: s.badge?.text })) });
  groups.push(
    {
      title: "Issue trackers",
      items: [
        { id: "linear", title: "Linear", value: data.linear.workspace ? data.linear.workspace.name : "off" },
        { id: "jira", title: "Jira", value: data.jira.site ? data.jira.site.title : "off" },
      ],
    },
    {
      title: "Instance",
      items: [
        {
          id: "sandboxes",
          title: "Sandboxes",
          value: boxes?.running.length ? (
            <>
              <Dot tone="info" />
              {boxes.running.length} running
            </>
          ) : boxes?.limit ? (
            `${boxes.limit} at once`
          ) : undefined,
        },
      ],
    },
    { title: "Notifications", items: [{ id: "mail", title: "Mail", value: mail ? (!mail.sends ? "off" : mail.email ? undefined : "no address") : undefined }] },
  );
  const module = sections.find((s) => s.id === hash);
  const known = BUILT_IN.includes(hash) || !!module;
  // A module's section is not loaded yet: wait for it instead of opening the agent.
  const waiting = !known && hash !== "" && !modules.data && !modules.error;
  const current = known ? hash : "agent";
  return (
    <>
      <PageHeader title="Settings" meta="Your tester, issue trackers, sandboxes and mail. Each change saves when you make it." />
      <div className="md:grid md:grid-cols-[13rem_minmax(0,1fr)] md:items-start md:gap-10">
        <StickyAside className="mb-8 md:mb-0">
          <SectionList groups={groups} current={current} />
        </StickyAside>
        <div className="max-w-3xl min-w-0">
          {problem && (
            <Notice tone="bad" className="mb-6">
              {problem}
            </Notice>
          )}
          {waiting ? (
            <Loading label="Loading this section" />
          ) : current === "sandboxes" ? (
            <Sandboxes />
          ) : current === "access" ? (
            <AgentAccess />
          ) : current === "linear" ? (
            <LinearSection linear={data.linear} lite={lite} reload={reload} />
          ) : current === "jira" ? (
            <JiraSection jira={data.jira} lite={lite} reload={reload} />
          ) : current === "mail" ? (
            <MailSection />
          ) : module ? (
            <ModuleSection key={module.id} s={module} reload={modules.reload} />
          ) : (
            <AgentSection d={data} reload={reload} />
          )}
        </div>
      </div>
    </>
  );
}
