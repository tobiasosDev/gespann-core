import { useState } from "react";
import { ago, api, ApiError, type WebhookDelivery, type WebhookInfo, type WebhookOutcome } from "../api.ts";
import { OUTCOMES } from "../outcome.ts";
import { Button, Chip, Field, Fold, Input, Mono, Notice } from "./ui.tsx";

const ALL: WebhookOutcome[] = ["FAIL", "BLOCKED", "PASS", "SKIP"];
const WORD: Record<WebhookOutcome, string> = { PASS: OUTCOMES.pass.word, FAIL: OUTCOMES.fail.word, BLOCKED: OUTCOMES.blocked.word, SKIP: OUTCOMES.skip.word };
const DOCS = "https://github.com/tobiasosDev/gespann-core/blob/main/docs/webhooks.md";

const message = (err: unknown) => (err instanceof ApiError ? err.message : String(err));

/** One line about a delivery: when, which event, what the receiver said. */
export function deliveryText(d: WebhookDelivery): string {
  const what = d.event === "webhook.test" ? "Test" : "Last delivery";
  if (d.ok) return `${what} ${ago(d.at)}: delivered, the receiver answered ${d.status}.`;
  const tries = d.attempts > 1 ? ` after ${d.attempts} tries` : "";
  return `${what} ${ago(d.at)}: not delivered${tries}. ${d.error ? d.error[0]!.toUpperCase() + d.error.slice(1) : ""}.`;
}

/**
 * The project's outgoing webhook (docs/webhooks.md): an address that gets a signed JSON summary when a run ends
 * with one of the chosen outcomes. The address's path and the secret never come back from the server; the
 * secret shows once, right after it was made. `own`: may change it (the manage role). A link to `#webhook` opens it.
 */
export function WebhookCard({ projectId, webhook, own, open, onChange }: { projectId: number; webhook: WebhookInfo | null; own: boolean; open?: boolean; onChange: () => Promise<void> }) {
  const [busy, setBusy] = useState<null | "save" | "test" | "remove" | "secret">(null);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [test, setTest] = useState<WebhookDelivery | null>(null);
  const [outcomes, setOutcomes] = useState<WebhookOutcome[] | null>(null);
  const [editing, setEditing] = useState(false);
  const chosen = outcomes ?? webhook?.outcomes ?? ["FAIL", "BLOCKED"];
  const last = test ?? webhook?.last ?? null;

  const act = async (kind: NonNullable<typeof busy>, path: string, body: unknown) => {
    setBusy(kind);
    setError(null);
    try {
      const res = await api<{ secret?: string; result?: WebhookDelivery | null }>(`/projects/${projectId}/webhook${path}`, body);
      if (res.secret) setSecret(res.secret);
      if (res.result) setTest(res.result);
      await onChange();
      return true;
    } catch (err) {
      setError(message(err));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const toggle = (o: WebhookOutcome, on: boolean) => {
    const next = ALL.filter((x) => (x === o ? on : chosen.includes(x)));
    if (!next.length) return setError("Choose at least one outcome.");
    setOutcomes(next);
    if (webhook) void act("save", "", { outcomes: next }).finally(() => setOutcomes(null));
  };

  const meta = !webhook ? "none" : webhook.last && !webhook.last.ok ? "last delivery failed" : `on ${chosen.map((o) => WORD[o].toLowerCase()).join(", ")}`;

  const outcomeChips = (
    <fieldset className="grid gap-2">
      <legend className="text-small font-medium">Send when a run is</legend>
      <div className="flex flex-wrap gap-2">
        {ALL.map((o) => (
          <Chip key={o} on={chosen.includes(o)} disabled={!own || busy !== null} onChange={(on) => toggle(o, on)}>
            {WORD[o]}
          </Chip>
        ))}
      </div>
    </fieldset>
  );

  const urlForm = (label: string, submit: string) => (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        const url = String(new FormData(event.currentTarget).get("url") ?? "").trim();
        if (!url) return setError("Enter the address that receives the webhook.");
        void act("save", "", { url, outcomes: chosen }).then((ok) => ok && setEditing(false));
      }}
    >
      <Field label={label} hint="https only. The receiver must answer with a 2xx status within 10 seconds.">
        <Input name="url" type="url" inputMode="url" autoComplete="off" placeholder="https://example.com/gespann" disabled={!own || busy !== null} />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" variant="outline" disabled={!own || busy !== null}>
          {busy === "save" ? "Saving…" : submit}
        </Button>
        {webhook && (
          <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );

  return (
    <Fold id="webhook" className="scroll-mt-16 md:scroll-mt-4" defaultOpen={open} title="Webhook" meta={meta}>
      <div className="grid gap-4 p-4">
        <p className="text-body text-muted-foreground">
          When a run ends, gespann sends a short signed JSON summary to your address: the verdict, the PR, what failed and a link to the run. Use it to post into chat or open tickets. <a className="underline underline-offset-2" href={DOCS} target="_blank" rel="noreferrer">How to check the signature</a>
        </p>

        {!webhook ? (
          <>
            {outcomeChips}
            {urlForm("Address", "Add webhook")}
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="text-body">Sends to</span>
              <Mono className="break-all">{webhook.url_hint}</Mono>
            </div>
            {outcomeChips}
            {editing ? (
              urlForm("New address", "Save address")
            ) : (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" disabled={!own || busy !== null} onClick={() => void act("test", "/test", {})}>
                  {busy === "test" ? "Sending…" : "Send test"}
                </Button>
                <Button size="sm" variant="ghost" disabled={!own || busy !== null} onClick={() => setEditing(true)}>
                  Change address
                </Button>
                <Button size="sm" variant="ghost" disabled={!own || busy !== null} onClick={() => void act("secret", "", { newSecret: true })}>
                  {busy === "secret" ? "Making…" : "New secret"}
                </Button>
                <Button size="sm" variant="danger" disabled={!own || busy !== null} onClick={() => void act("remove", "/remove", {}).then(() => setSecret(null))}>
                  {busy === "remove" ? "Removing…" : "Remove"}
                </Button>
              </div>
            )}
            {last ? <Notice tone={last.ok ? "ok" : "warn"}>{deliveryText(last)}</Notice> : <p className="text-small text-muted-foreground">Nothing sent yet. Send a test to check the address.</p>}
          </>
        )}

        {secret && (
          <Notice tone="info">
            Signing secret: <Mono className="break-all">{secret}</Mono>. Copy it to your receiver now; gespann does not show it again.
          </Notice>
        )}
        {error && <Notice tone="bad">{error}</Notice>}
      </div>
    </Fold>
  );
}
