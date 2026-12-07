import { useId, useState } from "react";
import { api } from "../api.ts";
import { Button, Dialog, Field, Input, Notice } from "./ui.tsx";

/**
 * After the first sign-in, when no sign-in brought an address: where gespann sends mail. The address
 * counts once the user opens the link mailed to it. "Skip for now" is always there, also while the mail
 * is on its way, so a slow mail server never locks the app. It asks again on the next visit until an
 * address waits for confirmation. Escape does not close it: the address is needed.
 */
export function EmailDialog({ onDone }: { onDone: () => void }) {
  const formId = useId();
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ confirmed: boolean }>("/settings/email", { email });
      if (r.confirmed) onDone();
      else setSent(email.trim());
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  // One dialog for both steps, so it stays open (and keeps focus inside) when the mail is on its way.
  return (
    <Dialog
      required
      onClose={onDone}
      title={sent ? "Check your inbox" : "Where should we send mail?"}
      description={
        sent ? (
          <>
            We sent a link to <span className="font-medium text-foreground">{sent}</span>. Open it to confirm the address. You can change it later in Settings.
          </>
        ) : (
          "gespann mails you when a project's PR tests keep failing. Your sign-in did not give us an address."
        )
      }
      actions={
        sent ? (
          <Button autoFocus onClick={onDone}>
            OK
          </Button>
        ) : (
          <>
            <Button type="button" variant="ghost" onClick={onDone}>
              Skip for now
            </Button>
            <Button type="submit" form={formId} disabled={busy || !email.trim()}>
              {busy ? "Sending…" : "Send confirmation link"}
            </Button>
          </>
        )
      }
    >
      {!sent && (
        <form
          id={formId}
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field label="Email">
            <Input autoFocus type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
          </Field>
          {error && <Notice tone="bad">{error}</Notice>}
        </form>
      )}
    </Dialog>
  );
}
